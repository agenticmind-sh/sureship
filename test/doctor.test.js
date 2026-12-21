// `sureship doctor`: each broken setup gives one plain reason and the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInit, workflowYaml, RULES_TEMPLATE } from '../src/commands/init.js';
import { confirmedRules, fakeSkill } from './helpers.js';
import { createWork } from '../src/work.js';
import { runDoctor, renderDoctor, checkWorkflow } from '../src/commands/doctor.js';
import { GitHub } from '../src/github.js';
import { generateSigningKey } from '../src/signing.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const made = generateSigningKey();
const other = generateSigningKey();

function keyFile(pem = made.privatePem, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'sureship-key-'));
  const file = join(dir, 'signing-key.pem');
  writeFileSync(file, pem);
  chmodSync(file, mode);
  return file;
}

/** A repo set up the way `sureship init` leaves it, with this machine's key listed. */
function healthy() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-doctor-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const env = { SURESHIP_SIGNING_KEY_FILE: keyFile(), HOME: root };
  runInit(root, { env, log: () => {} });
  writeFileSync(join(root, '.sureship/rules.md'), confirmedRules()); // a person filled in and confirmed the house rules
  fakeSkill(join(root, '.claude', 'skills')); // Cloudflare's security-audit skill, installed by the person
  return { root, env };
}

const settings = (root) => readFileSync(join(root, '.sureship/config.json'), 'utf8');

/** A fake GitHub that has the settings and workflow on main, and the given required checks. */
function gh(root, { contexts = ['sureship/verdict'], exists = true, files = null, adminsExempt = [], rulesError = null, planLimited = undefined, repo = {} } = {}) {
  const onBase = files ?? { '.sureship/config.json': settings(root), '.github/workflows/sureship.yml': workflowYaml() };
  return {
    repo: 'o/r',
    async repoInfo() {
      if (repo instanceof Error) throw repo;
      return repo;
    },
    async requiredChecks() {
      if (contexts instanceof Error) throw contexts;
      return { exists, contexts, adminsExempt, rulesError, ...(planLimited ? { planLimited } : {}) };
    },
    async getFile(path) {
      return onBase[path] ?? null;
    },
    async listDir(dir) {
      const names = Object.keys(onBase).filter((p) => p.startsWith(`${dir}/`));
      return names.length ? names.map((p) => ({ name: p.slice(dir.length + 1), path: p, type: 'file' })) : null;
    },
  };
}

const fails = (results) => results.filter((r) => r.status === 'fail');

/** Exactly one problem, with a plain reason and a fix. */
function oneProblem(results, area, reason, fix) {
  const f = fails(results);
  assert.equal(f.length, 1, `expected one problem, got: ${renderDoctor(results)}`);
  assert.equal(f[0].area, area);
  assert.match(f[0].reason, reason);
  assert.match(f[0].fix, fix);
}

test('a repo set up by init, with the check required, has nothing to fix', async () => {
  const { root, env } = healthy();
  const results = await runDoctor({ root, gh: gh(root), env });
  assert.deepEqual(results.filter((r) => r.status !== 'ok'), [], renderDoctor(results));
  assert.match(renderDoctor(results), /^sureship doctor: everything is set up/);
  assert.match(renderDoctor(results), /ok    house rules: \.sureship\/rules\.md is filled in and confirmed by Ana on 2026-12-15/);
  assert.match(renderDoctor(results), /ok    branch main: sureship\/verdict is a required check on main/);
});

test('house rules left to fill in are only worth knowing until a work item needs the idea stage', async () => {
  const { root, env } = healthy();
  writeFileSync(join(root, '.sureship/rules.md'), RULES_TEMPLATE);
  const plain = (await runDoctor({ root, env })).find((r) => r.area === 'house rules');
  assert.equal(plain.status, 'skip');
  assert.match(plain.reason, /Stack: still has a line to fill in.*Reviews don't need them; the idea stage will/);
  createWork(root, { slug: 'booking', path: 'full' });
  const full = (await runDoctor({ root, env })).find((r) => r.area === 'house rules');
  assert.equal(full.status, 'warn');
  assert.match(full.reason, /work item "booking" can't start the idea stage until they are confirmed/);
  assert.match(full.fix, /sureship rules confirm/);
});

test('missing or broken settings', async () => {
  const { root, env } = healthy();
  rmSync(join(root, '.sureship/config.json'));
  const r1 = await runDoctor({ root, env });
  oneProblem(r1, 'settings', /config\.json is missing/, /sureship init/);
  assert.match(r1.at(-1).reason, /GitHub was not checked, because the settings could not be read/);
  writeFileSync(join(root, '.sureship/config.json'), '{ "version": 1, ');
  oneProblem(await runDoctor({ root, env }), 'settings', /is not valid JSON/, /docs\/config\.md/);
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, mode: 'sometimes' }));
  oneProblem(await runDoctor({ root, env }), 'settings', /mode/, /docs\/config\.md/);
});

test('no reviewer keys in the settings', async () => {
  const { root, env } = healthy();
  const raw = JSON.parse(settings(root));
  raw.reviewers.keys = [];
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify(raw));
  const results = await runDoctor({ root, gh: gh(root), env: { HOME: root } });
  oneProblem(results, 'reviewer keys', /reviewers\.keys is empty in \.sureship\/config\.json, so no review can count/, /sureship keys new/);
  assert.ok(results.some((r) => r.area === 'signing key' && r.status === 'warn'), 'no key here is a warning, not a problem');
  // a key on this machine is not also reported as "not listed" when the list is empty
  oneProblem(await runDoctor({ root, gh: gh(root), env }), 'reviewer keys', /is empty/, /keys new/);
});

test('a signing key that is not in the settings, unreadable, or readable by others', async () => {
  const { root } = healthy();
  oneProblem(await runDoctor({ root, gh: gh(root), env: { SURESHIP_SIGNING_KEY_FILE: keyFile(other.privatePem), HOME: root } }), 'signing key', /is not in reviewers\.keys, so the check would ignore its reviews/, /sureship keys show/);
  oneProblem(await runDoctor({ root, gh: gh(root), env: { SURESHIP_SIGNING_KEY_FILE: join(root, 'nope.pem'), HOME: root } }), 'signing key', /does not exist, so reviews can't be signed here/, /SURESHIP_SIGNING_KEY_FILE/);
  oneProblem(await runDoctor({ root, gh: gh(root), env: { SURESHIP_SIGNING_KEY: 'garbage', HOME: root } }), 'signing key', /could not be read/, /keys new --force/);
  if (process.platform !== 'win32') {
    const loose = keyFile(made.privatePem, 0o644);
    oneProblem(await runDoctor({ root, gh: gh(root), env: { SURESHIP_SIGNING_KEY_FILE: loose, HOME: root } }), 'signing key', /can be read by other users/, new RegExp(`chmod 600 ${loose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
});

test('a missing or broken workflow', async () => {
  const { root, env } = healthy();
  const wf = join(root, '.github/workflows/sureship.yml');
  rmSync(wf);
  oneProblem(await runDoctor({ root, gh: gh(root), env }), 'workflow', /sureship\.yml is missing, so nothing publishes the sureship\/verdict check/, /sureship init/);
  const good = workflowYaml();
  const broken = [
    [good.replace('uses: agenticmind-sh/sureship@v0.1', 'uses: someone/else@v1'), /doesn't run the Sureship action/, /agenticmind-sh\/sureship@v0\.1/],
    [good.replace('pull_request_target:', 'pull_request:'), /doesn't run on pull_request_target/, /pull_request_target/],
    [good.replace('statuses: write', 'statuses: read'), /doesn't grant "statuses: write"/, /statuses: write/],
    [good.replace('    steps:\n', '    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n'), /checks out the pull request's code in a pull_request_target workflow/, /remove the checkout step/],
  ];
  for (const [text, reason, fix] of broken) {
    writeFileSync(wf, text);
    oneProblem(await runDoctor({ root, gh: gh(root), env }), 'workflow', reason, fix);
  }
  const noComments = checkWorkflow(good.replace(/  issue_comment:\n    types: \[created, edited, deleted\]\n/, ''));
  assert.deepEqual(noComments.map((r) => r.status), ['ok', 'warn']);
  assert.match(noComments[1].reason, /doesn't update the check until the next push/);
  assert.deepEqual(checkWorkflow(good.replace(/^# .*\n/gm, '')).map((r) => r.status), ['ok'], 'comments are not needed');
  const flow = good.replace(/on:\n[\s\S]*?\n\npermissions:/, 'on: [pull_request_target, pull_request_review, issue_comment]\n\npermissions:');
  assert.notEqual(flow, good);
  assert.deepEqual(checkWorkflow(flow).map((r) => r.status), ['ok'], 'triggers written as a list count too');
});

test('the check is not required on a guarded branch, or the branch does not exist', async () => {
  const { root, env } = healthy();
  oneProblem(await runDoctor({ root, gh: gh(root, { contexts: ['ci / test'] }), env }), 'branch main', /is not a required check on main, so a pull request can merge without a clean review/, /Settings > Branches.*A repository admin has to do this/);
  oneProblem(await runDoctor({ root, gh: gh(root, { contexts: [] }), env }), 'branch main', /not a required check/, /require the "sureship\/verdict" status check on main/);
  oneProblem(await runDoctor({ root, gh: gh(root, { exists: false }), env }), 'branch main', /main is in baseBranches but doesn't exist in o\/r on GitHub/, /baseBranches/);
});

test('the check goes by the base branch, so its settings and workflow are checked too', async () => {
  const { root, env } = healthy();
  const base = (edit) => {
    const raw = JSON.parse(settings(root));
    edit(raw);
    return JSON.stringify(raw, null, 2);
  };
  const wf = workflowYaml();
  // newer settings here than on main: a warning
  const r = await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': base((c) => { c.gates = []; }), '.github/workflows/sureship.yml': wf } }), env });
  assert.deepEqual(fails(r), [], renderDoctor(r));
  assert.ok(r.some((x) => x.status === 'warn' && /differs from the one on main, and the check goes by main's/.test(x.reason)), renderDoctor(r));
  // nothing on main: problems, since nothing posts or configures the check there
  const r2 = await runDoctor({ root, gh: gh(root, { files: {} }), env });
  assert.deepEqual(fails(r2).map((x) => x.reason.split(',')[0]), [".sureship/config.json isn't on main", 'no workflow on main runs the Sureship action']);
  // main's copies are weak in ways that this checkout isn't
  const cases = [
    [{ '.sureship/config.json': base((c) => { c.mode = 'off'; }), '.github/workflows/sureship.yml': wf }, /mode is "off" in \.sureship\/config\.json on main/, /"enforce"/],
    [{ '.sureship/config.json': base((c) => { c.reviewers.keys = []; }), '.github/workflows/sureship.yml': wf }, /reviewers\.keys is empty in \.sureship\/config\.json on main/, /keys new/],
    [{ '.sureship/config.json': '{ "version": ', '.github/workflows/sureship.yml': wf }, /not valid JSON/, /docs\/config\.md/],
    [{ '.sureship/config.json': base((c) => { c.baseBranches = ['develop']; }), '.github/workflows/sureship.yml': wf }, /on main doesn't list main in baseBranches.*passes every pull request into main/, /add "main" to "baseBranches"/],
    [{ '.sureship/config.json': settings(root), '.github/workflows/sureship.yml': wf.replace('statuses: write', 'statuses: read') }, /sureship\.yml on main doesn't grant "statuses: write"/, /statuses: write/],
  ];
  for (const [files, reason, fix] of cases) oneProblem(await runDoctor({ root, gh: gh(root, { files }), env }), 'branch main', reason, fix);
});

test('when GitHub could not confirm the check, doctor says it was not verified', async () => {
  const { root, env } = healthy();
  const unverified = async (opts, reason) => {
    const r = await runDoctor({ root, gh: gh(root, opts), env });
    assert.deepEqual(fails(r), [], renderDoctor(r));
    assert.ok(r.some((x) => x.unverified && reason.test(x.reason)), renderDoctor(r));
    assert.match(renderDoctor(r), /^sureship doctor: 0 problems, \d+ warnings?\. Not verified: whether sureship\/verdict is required on GitHub$/m);
  };
  await unverified({ repo: null }, /isn't visible with this token/);
  await unverified({ repo: new Error('Bad credentials') }, /could not be read on GitHub.*Bad credentials/);
  await unverified({ contexts: new Error('rate limited') }, /branch rules for main could not be read.*rate limited/);
  await unverified({ contexts: [], rulesError: 'GitHub GET /rules failed (403)' }, /its rulesets could not be read/);
  // classic protection already requires it: the rulesets error doesn't matter
  const ok = await runDoctor({ root, gh: gh(root, { rulesError: 'x' }), env });
  assert.deepEqual(ok.filter((x) => x.status !== 'ok'), [], renderDoctor(ok));
  // the check is required, but main's files couldn't be read: the header says which part is open
  const files = gh(root);
  files.getFile = async () => { throw new Error('timed out'); };
  const partly = await runDoctor({ root, gh: files, env });
  assert.match(renderDoctor(partly), /^sureship doctor: 0 problems, 1 warning\. Not verified: the settings and workflow on main$/m);
  // admins exempt from classic protection: a warning
  const admins = await runDoctor({ root, gh: gh(root, { adminsExempt: ['sureship/verdict'] }), env });
  assert.ok(admins.some((x) => x.status === 'warn' && /doesn't apply the check to admins/.test(x.reason)), renderDoctor(admins));
});

test('GitHub.requiredChecks reads branch protection and rulesets', async () => {
  const fake = (routes) => async (url) => {
    const path = new URL(url).pathname;
    const hit = routes[path];
    const status = hit === undefined ? 404 : hit instanceof Error ? 403 : 200;
    const body = status === 200 ? hit : { message: status === 404 ? 'Not Found' : 'Resource not accessible' };
    return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body), headers: new Map() };
  };
  const run = (routes) => new GitHub({ token: 't', repo: 'o/r', fetch: fake(routes) }).requiredChecks('main');
  const branch = (protectedOn, rsc) => ({ protected: protectedOn, protection: { enabled: protectedOn, required_status_checks: rsc } });
  const B = '/repos/o/r/branches/main';
  const R = '/repos/o/r/rules/branches/main';
  assert.deepEqual(await run({}), { exists: false, contexts: [], adminsExempt: [], rulesError: null });
  // the shape GitHub returns for an unprotected branch
  assert.deepEqual(await run({ [B]: branch(false, { checks: [], contexts: [], enforcement_level: 'off' }), [R]: [] }), { exists: true, contexts: [], adminsExempt: [], rulesError: null });
  // enforcement "off" doesn't count, even with contexts listed
  assert.deepEqual((await run({ [B]: branch(true, { contexts: ['sureship/verdict'], enforcement_level: 'off' }), [R]: [] })).contexts, []);
  const everyone = await run({ [B]: branch(true, { contexts: ['sureship/verdict'], checks: [{ context: 'ci' }], enforcement_level: 'everyone' }), [R]: [] });
  assert.deepEqual(everyone.contexts.sort(), ['ci', 'sureship/verdict']);
  assert.deepEqual(everyone.adminsExempt, []);
  const admins = await run({ [B]: branch(true, { contexts: ['sureship/verdict'], enforcement_level: 'non_admins' }), [R]: [] });
  assert.deepEqual(admins.adminsExempt, ['sureship/verdict']);
  const ruleset = [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'sureship/verdict' }] } }];
  const both = await run({ [B]: branch(true, { contexts: ['sureship/verdict'], enforcement_level: 'non_admins' }), [R]: ruleset });
  assert.deepEqual(both, { exists: true, contexts: ['sureship/verdict'], adminsExempt: ['sureship/verdict'], rulesError: null }, "a ruleset's bypass list can't be seen, so admins stay exempt");
  const noRules = await run({ [B]: branch(true, { contexts: ['ci'], enforcement_level: 'everyone' }) });
  assert.deepEqual(noRules, { exists: true, contexts: ['ci'], adminsExempt: [], rulesError: null }, 'no rulesets on this GitHub is not an error');
  const rulesOnly = await run({ [B]: branch(false, { contexts: [], enforcement_level: 'off' }), [R]: ruleset });
  assert.deepEqual(rulesOnly.contexts, ['sureship/verdict']);
  const denied = await run({ [B]: branch(true, { contexts: ['ci'], enforcement_level: 'everyone' }), [R]: new Error() });
  assert.deepEqual(denied.contexts, ['ci'], 'what classic protection showed is kept');
  assert.match(denied.rulesError, /403/);
  assert.equal(denied.planLimited, undefined, 'a plain 403 is not the free-plan case');
});

test('a private repository on the free plan is told plainly that the check cannot be required', async () => {
  const free = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/repos/o/r/branches/main') return { ok: true, status: 200, json: async () => ({ protected: false }), text: async () => '{}', headers: new Map() };
    const body = { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' };
    return { ok: false, status: 403, json: async () => body, text: async () => JSON.stringify(body), headers: new Map() };
  };
  const req = await new GitHub({ token: 't', repo: 'o/r', fetch: free }).requiredChecks('main');
  assert.equal(req.planLimited, true);
  assert.deepEqual(req.contexts, []);
  const { root, env } = healthy();
  const r = await runDoctor({ root, gh: gh(root, { contexts: [], rulesError: 'GitHub GET failed (403): Upgrade to GitHub Pro', planLimited: true }), env });
  const f = r.find((x) => x.status === 'fail' && /private repository on a GitHub plan without branch protection/.test(x.reason));
  assert.ok(f, renderDoctor(r));
  assert.equal(f.unverified, undefined, 'this is known, not unverified');
  assert.match(f.fix, /make the repository public, or move its owner to a paid GitHub plan/);
});

test('weak settings, an unignored cache and broken lessons are warnings', async () => {
  const { root, env } = healthy();
  const raw = JSON.parse(settings(root));
  raw.mode = 'warn';
  raw.gates = [];
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify(raw));
  writeFileSync(join(root, '.sureship/.gitignore'), '');
  mkdirSync(join(root, '.sureship/lessons'));
  writeFileSync(join(root, '.sureship/lessons/ui.md'), '## 2026-12-01: Half\n- paths: a/**\n');
  const r = await runDoctor({ root, gh: gh(root), env });
  assert.deepEqual(fails(r), []);
  const warns = r.filter((x) => x.status === 'warn').map((x) => `${x.area}: ${x.reason} | ${x.fix}`);
  assert.ok(warns.some((w) => /^settings: mode is "warn"/.test(w)), warns.join('\n'));
  assert.ok(warns.some((w) => /^gates: no gates are set/.test(w)));
  assert.ok(warns.some((w) => /^progress cache: \.sureship\/state\/ is not ignored.*\| add `state\/` to \.sureship\/\.gitignore/.test(w)));
  assert.ok(warns.some((w) => /^lessons: 1 problem in \.sureship\/lessons\//.test(w)));
});

test('mode "off" is a problem, and a relative key path is checked for its permissions', async () => {
  const { root, env } = healthy();
  const raw = JSON.parse(settings(root));
  raw.mode = 'off';
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify(raw));
  oneProblem(await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': settings(root), '.github/workflows/sureship.yml': workflowYaml() } }), env }), 'settings', /mode is "off".*passes every pull request/, /"enforce"/);
  if (process.platform !== 'win32') {
    const { root: r2 } = healthy();
    const loose = keyFile(made.privatePem, 0o644);
    const rel = loose.slice(1); // relative to /
    const cwd = process.cwd();
    process.chdir('/');
    try {
      oneProblem(await runDoctor({ root: r2, gh: gh(r2), env: { SURESHIP_SIGNING_KEY_FILE: rel, HOME: r2 } }), 'signing key', /can be read by other users/, /chmod 600 \//);
    } finally {
      process.chdir(cwd);
    }
  }
});

test('other valid ways to write the workflow are accepted, and other checkouts are caught', async () => {
  const good = workflowYaml();
  const okAs = (text, why) => assert.deepEqual(checkWorkflow(text).map((r) => r.status), ['ok'], `${why}: ${renderDoctor(checkWorkflow(text))}`);
  okAs(good.replace(/on:\n[\s\S]*?\n\npermissions:/, 'on:\n  - pull_request_target\n  - pull_request_review\n  - issue_comment\n\npermissions:'), 'a block list of triggers');
  okAs(good.replace('pull_request_target:', "'pull_request_target':").replace('issue_comment:', '"issue_comment":'), 'quoted keys');
  okAs(good.replace(/permissions:\n(  .*\n)+/, 'permissions: { statuses: write, pull-requests: read }\n'), 'flow-style permissions');
  const bad = (text, reason) => {
    const r = checkWorkflow(text);
    assert.ok(r.some((x) => x.status === 'fail' && reason.test(x.reason)), renderDoctor(r));
  };
  bad(good.replace('    steps:\n', '    steps:\n      - uses: Actions/Checkout@v4\n        with:\n          ref: refs/pull/${{ github.event.number }}/merge\n'), /checks out the pull request's code/);
  bad(good.replace('    steps:\n', '    steps:\n      - run: gh pr checkout ${{ github.event.number }}\n'), /checks out the pull request's code/);
  bad(good.replace('    steps:\n', '    steps:\n      - run: git fetch origin pull/1/head\n'), /checks out the pull request's code/);
  // a plain checkout gets the base branch: needless, so only a warning
  const plain = checkWorkflow(good.replace('    steps:\n', '    steps:\n      - uses: actions/checkout@v4\n'));
  assert.deepEqual(plain.map((r) => r.status), ['ok', 'warn'], renderDoctor(plain));
  assert.match(plain[1].reason, /checks out code, which the Sureship action doesn't need/);
  // the workflow under another name is found
  const { root, env } = healthy();
  rmSync(join(root, '.github/workflows/sureship.yml'));
  writeFileSync(join(root, '.github/workflows/gate.yaml'), good);
  writeFileSync(join(root, '.github/workflows/ci.yml'), 'on: push\njobs: {}\n');
  const r = await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': settings(root), '.github/workflows/gate.yaml': good } }), env });
  assert.deepEqual(r.filter((x) => x.status !== 'ok'), [], renderDoctor(r));
  assert.ok(r.some((x) => /gate\.yaml publishes/.test(x.reason)));
  // a sureship.yml without the action doesn't hide the workflow that has it
  writeFileSync(join(root, '.github/workflows/sureship.yml'), 'on: push\njobs: {}\n');
  const r2 = await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': settings(root), '.github/workflows/gate.yaml': good } }), env });
  assert.deepEqual(r2.filter((x) => x.status !== 'ok'), [], renderDoctor(r2));
  // on the base branch the workflow is found under its own name there
  rmSync(join(root, '.github/workflows/sureship.yml'));
  const r3 = await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': settings(root), '.github/workflows/sureship.yml': 'on: push\n', '.github/workflows/old-gate.yml': good } }), env });
  assert.deepEqual(r3.filter((x) => x.status !== 'ok'), [], renderDoctor(r3));
});

test('without GitHub access doctor says what it skipped; the CLI exits 1 on a problem, 2 when unverified', () => {
  const { root, env } = healthy();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: '' } });
  const ok = run('doctor', '--offline');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /skip  github: GitHub was not checked: asked for --offline/);
  assert.match(ok.stdout, /fix: run doctor again with GitHub access/);
  const unchecked = run('doctor');
  assert.equal(unchecked.status, 2, 'nothing wrong was found, but the required check was not verified');
  assert.match(unchecked.stdout, /Not verified: whether sureship\/verdict is required on GitHub/);
  rmSync(join(root, '.github/workflows/sureship.yml'));
  const bad = run('doctor', '--offline', '--json');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).results.find((r) => r.status === 'fail').area, 'workflow');
});

test('doctor says whether Cloudflare\'s security-audit skill is installed, as review.securityAudit needs', async () => {
  const { root, env } = healthy();
  const audit = async () => (await runDoctor({ root, env })).find((r) => r.area === 'security audit');
  assert.equal((await audit()).status, 'ok');
  assert.match((await audit()).reason, /installed at .*security-audit \(review\.securityAudit: advise\)/);
  rmSync(join(root, '.claude'), { recursive: true });
  let r = await audit();
  assert.equal(r.status, 'warn');
  assert.match(r.fix, /github\.com\/cloudflare\/security-audit-skill/);
  const raw = JSON.parse(settings(root));
  raw.review = { ...(raw.review || {}), securityAudit: 'require' };
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify(raw));
  r = await audit();
  assert.equal(r.status, 'fail');
  assert.match(r.reason, /is require, but Cloudflare's security-audit skill is not found in/);
  raw.review.securityAudit = 'off';
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify(raw));
  assert.equal((await audit()).status, 'skip');
});

test('with risk.authorSignoff on, doctor warns when more than one person can write to the repo', async () => {
  const { root, env } = healthy();
  const file = join(root, '.sureship/config.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.risk = { ...(cfg.risk || {}), authorSignoff: true };
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  const withWriters = (writers) => Object.assign(gh(root), { writers: async () => { if (writers instanceof Error) throw writers; return writers; } });
  let r = await runDoctor({ root, gh: withWriters(['zach', 'sam']), env });
  const warn = r.find((x) => x.area === 'author sign-off');
  assert.equal(warn.status, 'warn', renderDoctor(r));
  assert.match(warn.reason, /risk\.authorSignoff is on, but 2 people can write to o\/r \(zach, sam\)/);
  assert.match(warn.fix, /turn risk\.authorSignoff off/);
  r = await runDoctor({ root, gh: withWriters(['zach']), env });
  const solo = r.find((x) => x.area === 'author sign-off');
  assert.equal(solo.status, 'ok', renderDoctor(r));
  assert.match(solo.reason, /GitHub Apps and workflows that can write aren't in that list/);
  r = await runDoctor({ root, gh: withWriters([]), env });
  assert.match(r.find((x) => x.area === 'author sign-off').reason, /listed nobody who can write/);
  r = await runDoctor({ root, gh: withWriters(new Error('403')), env });
  assert.match(r.find((x) => x.area === 'author sign-off').reason, /couldn't be read: 403/);
  // a workflow that doesn't run on edited reviews: a sign-off taken back would leave the status green
  const wfFile = join(root, '.github/workflows/sureship.yml');
  const wfText = readFileSync(wfFile, 'utf8');
  assert.match(wfText, /types: \[submitted, edited, dismissed\]/);
  writeFileSync(wfFile, wfText.replace('types: [submitted, edited, dismissed]', 'types: [submitted, dismissed]'));
  r = await runDoctor({ root, gh: withWriters(['zach']), env });
  assert.ok(r.some((x) => x.area === 'author sign-off' && x.status === 'warn' && /doesn't run the check when a review is edited/.test(x.reason)), renderDoctor(r));
  writeFileSync(wfFile, wfText);
  // off by default: nothing to say
  cfg.risk.authorSignoff = false;
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  writeFileSync(wfFile, wfText.replace('types: [submitted, edited, dismissed]', 'types: [submitted, dismissed]'));
  r = await runDoctor({ root, gh: withWriters(['zach', 'sam']), env });
  assert.equal(r.find((x) => x.area === 'author sign-off'), undefined);
});
