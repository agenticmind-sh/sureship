// `sureship doctor`: each broken setup gives one plain reason and the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInit, workflowYaml } from '../src/commands/init.js';
import { runDoctor, renderDoctor, checkWorkflow } from '../src/commands/doctor.js';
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
  return { root, env };
}

const settings = (root) => readFileSync(join(root, '.sureship/config.json'), 'utf8');

/** A fake GitHub that has the settings and workflow on main, and the given required checks. */
function gh(root, { contexts = ['sureship/verdict'], exists = true, files = null } = {}) {
  const onBase = files ?? { '.sureship/config.json': settings(root), '.github/workflows/sureship.yml': workflowYaml() };
  return {
    repo: 'o/r',
    async requiredChecks() {
      return { exists, protected: contexts.length > 0, contexts };
    },
    async getFile(path) {
      return onBase[path] ?? null;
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
  assert.match(renderDoctor(results), /^sureship doctor: everything checked is set up/);
  assert.match(renderDoctor(results), /ok    branch main: sureship\/verdict is a required check on main/);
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
  oneProblem(results, 'reviewer keys', /reviewers\.keys is empty, so no review can count/, /sureship keys new/);
  assert.ok(results.some((r) => r.area === 'signing key' && r.status === 'warn'), 'no key here is a warning, not a problem');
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
    [good.replace('    steps:\n', '    steps:\n      - uses: actions/checkout@v4\n'), /checks out code in a pull_request_target workflow/, /remove the checkout step/],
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
  oneProblem(await runDoctor({ root, gh: gh(root, { exists: false }), env }), 'branch main', /main is in baseBranches but doesn't exist on GitHub/, /baseBranches/);
});

test('settings or workflow not yet on the base branch are warnings, with the fix', async () => {
  const { root, env } = healthy();
  const r = await runDoctor({ root, gh: gh(root, { files: { '.sureship/config.json': '{"version":1}' } }), env });
  assert.deepEqual(fails(r), []);
  const warns = r.filter((x) => x.status === 'warn').map((x) => x.reason);
  assert.ok(warns.some((w) => /differs from the one on main, and the check goes by main's/.test(w)), warns.join('\n'));
  assert.ok(warns.some((w) => /sureship\.yml isn't on main yet/.test(w)));
  const r2 = await runDoctor({ root, gh: gh(root, { files: {} }), env });
  assert.ok(r2.some((x) => /config\.json isn't on main yet/.test(x.reason)));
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

test('without GitHub access doctor says what it skipped, and the CLI exits 1 on a problem', () => {
  const { root, env } = healthy();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: '' } });
  const ok = run('doctor', '--offline');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /skip  github: GitHub was not checked: asked for --offline/);
  assert.match(ok.stdout, /fix: run doctor again with GitHub access/);
  rmSync(join(root, '.github/workflows/sureship.yml'));
  const bad = run('doctor', '--offline', '--json');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).results.find((r) => r.status === 'fail').area, 'workflow');
});
