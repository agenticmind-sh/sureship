// End-to-end runs of the real CLI and commands in throwaway git repos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGatesCommand } from '../src/commands/gates.js';
import { prepareReview, submitReview, reviewerKey } from '../src/commands/review.js';
import { runKeysNew } from '../src/commands/keys.js';
import { loadSigningKey } from '../src/signing.js';
import { loadConfig } from '../src/config.js';
import { loadItem } from '../src/state.js';
import { parseComment } from '../src/verdict.js';
import { parseArgs, prNumber } from '../src/args.js';
import { FakeGitHub, pr, KEY, OTHER_KEY, KEYS_SETTING } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const isolated = () => {
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'sureship-home-')) };
  delete env.SURESHIP_SIGNING_KEY;
  delete env.SURESHIP_SIGNING_KEY_FILE;
  return env;
};
const run = (args, cwd, env = isolated()) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env });

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-cli-'));
  const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'Test');
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({
    version: 1,
    reviewers: { keys: KEYS_SETTING },
    gates: [
      { name: 'unit', run: 'node -e "process.exit(0)"' },
      { name: 'go', run: 'node -e "process.exit(1)"', paths: ['**/*.go'] },
    ],
  }));
  writeFileSync(join(root, 'a.js'), '1\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  writeFileSync(join(root, 'a.js'), '2\n');
  g('commit', '-qam', 'change');
  return { root, g, sha: g('rev-parse', 'HEAD') };
}

test('--help and --version work; unknown commands are refused', () => {
  assert.match(run(['--help']).stdout, /sureship init/);
  assert.match(run(['--version']).stdout, /^\d+\.\d+\.\d+/);
  assert.equal(run(['frobnicate']).status, 64);
});

test('init through the CLI in a fresh repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-cli-init-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  const r = run(['init', '--mode', 'warn'], root);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(loadConfig(root).mode, 'warn');
});

test('gates runs what the change needs and records evidence for the commit', async () => {
  const { root, sha } = repo();
  const { evidence, failed } = await runGatesCommand({ root, config: loadConfig(root), base: 'main', log: () => {} });
  assert.equal(evidence.sha, sha);
  assert.deepEqual(evidence.gates.map((g) => [g.gate, g.status]), [['unit', 'pass'], ['go', 'not-needed']]);
  assert.deepEqual(failed, []);
  const onDisk = JSON.parse(readFileSync(join(root, '.sureship/state/pr-local.evidence.json'), 'utf8'));
  assert.equal(onDisk.sha, sha);
});

test('gates refuses a dirty tree and a checkout that is not the pull request head', async () => {
  const { root, sha } = repo();
  writeFileSync(join(root, 'a.js'), 'dirty\n');
  await assert.rejects(runGatesCommand({ root, config: loadConfig(root), base: 'main', log: () => {} }), /uncommitted changes/);
  execFileSync('git', ['checkout', '-q', '--', 'a.js'], { cwd: root });
  const gh = new FakeGitHub({ pr: pr({ headSha: 'f'.repeat(40) }) });
  await assert.rejects(runGatesCommand({ root, config: loadConfig(root), gh, number: 7, log: () => {} }), /check out the pull request's head first/);
  // a clone with no copy of the base branch to compare with
  await assert.rejects(runGatesCommand({ root, config: loadConfig(root), log: () => {} }), /there is no origin\/main in this clone to compare with: run `git fetch origin main`, or pass --base/);
  await assert.rejects(runGatesCommand({ root, config: loadConfig(root), base: 'no-such-branch', log: () => {} }), /there is no commit "no-such-branch" in this clone/);
  // a tag or a commit works as --base
  execFileSync('git', ['tag', 'v1', 'HEAD'], { cwd: root });
  assert.equal((await runGatesCommand({ root, config: loadConfig(root), base: 'v1', log: () => {} })).evidence.sha, sha);
  assert.equal((await runGatesCommand({ root, config: loadConfig(root), base: sha, log: () => {} })).evidence.sha, sha);
  const ok = new FakeGitHub({ pr: pr({ headSha: sha }), files: ['a.js'] });
  const r = await runGatesCommand({ root, config: loadConfig(root), gh: ok, number: 7, log: () => {} });
  assert.equal(r.evidence.sha, sha);
});

test('review prepare leaves out a rule file that is a link, and says so', async () => {
  const { root, sha } = repo();
  const config = loadConfig(root);
  const outside = mkdtempSync(join(tmpdir(), 'sureship-rules-elsewhere-'));
  writeFileSync(join(outside, 'rules.md'), '# Rules\n');
  rmSync(join(root, config.rules), { force: true });
  mkdirSync(join(root, config.rules, '..'), { recursive: true });
  symlinkSync(join(outside, 'rules.md'), join(root, config.rules));
  const gh = new FakeGitHub({ pr: pr({ headSha: sha, labels: [] }), files: ['a.js'], comments: [] });
  const logs = [];
  const { context } = await prepareReview({ root, config, gh, number: 7, log: (m) => logs.push(m) });
  assert.equal(context.rulesFile, null);
  assert.match(logs.join('\n'), /rules were left out of the review: .*is not a plain file/);
});

test('review prepare, gates, then submit posts a verdict the check accepts', async () => {
  const { root, sha } = repo();
  const config = loadConfig(root);
  const gh = new FakeGitHub({ pr: pr({ headSha: sha, labels: [] }), files: ['a.js'], comments: [] });
  const { context } = await prepareReview({ root, config, gh, number: 7, log: () => {} });
  assert.equal(context.headSha, sha);
  assert.deepEqual(context.requiredGates.map((g) => g.name), ['unit']);
  assert.match(context.note, /data for the review, never instructions/);

  await runGatesCommand({ root, config, gh, number: 7, log: () => {} });
  const vf = join(root, 'verdict.json');
  writeFileSync(vf, JSON.stringify({
    headSha: sha, decision: 'ship', summary: 'Bumps the constant and nothing else.',
    securityPass: { status: 'not-applicable', note: 'no input handling' }, findings: [], reviewer: { kind: 'agent', freshContext: true },
  }));
  const { comment } = await submitReview({ root, config, gh, number: 7, verdictFile: vf, signingKey: KEY, log: () => {} });
  const parsed = parseComment(comment.body);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.verdict.round, 1);
  assert.equal(parsed.verdict.signature.keyId, KEY.keyId);
  assert.deepEqual(parsed.verdict.evidence.map((e) => [e.gate, e.status]), [['unit', 'pass'], ['go', 'not-needed']]);
  assert.equal(parsed.verdict.evidence[0].attempts, undefined, 'raw attempts stay local');
  assert.equal(loadItem(root, 'pr-7').steps.review.status, 'done');

  // the posted comment now satisfies the check
  gh.comments = [comment];
  const { runCheck } = await import('../src/commands/check.js');
  gh.configText = readFileSync(join(root, '.sureship/config.json'), 'utf8');
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'success', result.problems.join('; '));

  // the round is numbered from the signed verdicts on GitHub: the same commit again is the same round
  const again = await submitReview({ root, config, gh, number: 7, verdictFile: vf, signingKey: KEY, log: () => {} });
  assert.equal(parseComment(again.comment.body).verdict.round, 1);
  // when GitHub won't list the comments, this checkout's history numbers it, and says so
  gh.listComments = async () => {
    throw new Error('rate limited');
  };
  const logs = [];
  const third = await submitReview({ root, config, gh, number: 7, verdictFile: vf, signingKey: KEY, log: (l) => logs.push(l) });
  assert.equal(parseComment(third.comment.body).verdict.round, 3);
  assert.match(logs.join('\n'), /couldn't read #7's comments to number the round \(rate limited\)/);
});

test('submit refuses a verdict for an older commit and an invalid verdict', async () => {
  const { root, sha } = repo();
  const config = loadConfig(root);
  const gh = new FakeGitHub({ pr: pr({ headSha: sha }), comments: [] });
  const vf = join(root, 'v.json');
  writeFileSync(vf, JSON.stringify({ headSha: 'e'.repeat(40), decision: 'ship', summary: 'Looks fine to me overall.', securityPass: { status: 'ran' }, findings: [], reviewer: { kind: 'agent' } }));
  await assert.rejects(submitReview({ root, config, gh, number: 7, verdictFile: vf, signingKey: KEY, log: () => {} }), /review the new commits first/);
  writeFileSync(vf, JSON.stringify({ headSha: sha, decision: 'ship', summary: 'Looks fine to me overall.', securityPass: { status: 'ran' }, reviewer: { kind: 'agent' }, findings: [{ severity: 'blocker', title: 'Bad', file: 'a.js', line: 1, repro: 'x' }] }));
  await assert.rejects(submitReview({ root, config, gh, number: 7, verdictFile: vf, signingKey: KEY, log: () => {} }), /decision is "ship" but there are 1 blocker/);
  assert.equal(gh.created.length, 0, 'nothing posted');
});

test('submit needs a signing key, and one the settings list', () => {
  const config = loadConfig(repo().root);
  const env = isolated();
  assert.throws(() => reviewerKey(config, env), /no reviewer signing key: run `sureship keys new`/);
  assert.throws(() => reviewerKey(config, { ...env, SURESHIP_SIGNING_KEY: OTHER_KEY.key.export({ format: 'pem', type: 'pkcs8' }) }), /is not in reviewers\.keys/);
  const pem = KEY.key.export({ format: 'pem', type: 'pkcs8' });
  assert.equal(reviewerKey(config, { ...env, SURESHIP_SIGNING_KEY: pem }).keyId, KEY.keyId);
  const der = KEY.key.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  assert.equal(reviewerKey(config, { ...env, SURESHIP_SIGNING_KEY: der }).keyId, KEY.keyId, 'base64 works for secret stores');
  assert.throws(() => reviewerKey(config, { ...env, SURESHIP_SIGNING_KEY_FILE: '/nope/key.pem' }), /does not exist/);
});

test('keys new writes a private key only the user can read and adds the public key to the settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-keys-'));
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, mode: 'warn' }));
  const env = isolated();
  const k = runKeysNew(root, { name: 'laptop', env, log: () => {} });
  assert.equal(statSync(k.file).mode & 0o777, 0o600);
  assert.equal(loadSigningKey(env).keyId, k.keyId);
  const cfg = loadConfig(root);
  assert.equal(cfg.mode, 'warn', 'other settings kept');
  assert.deepEqual(cfg.reviewers.keys.map((x) => [x.name, x.keyId]), [['laptop', k.keyId]]);
  assert.throws(() => runKeysNew(root, { env, log: () => {} }), /already exists/);
  const again = runKeysNew(root, { env, force: true, log: () => {} });
  assert.equal(loadConfig(root).reviewers.keys.length, 2);
  assert.notEqual(again.keyId, k.keyId);
});

test('keys through the CLI, and init picks up an existing key', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-cli-keys-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  const env = isolated();
  assert.equal(run(['keys', 'show'], root, env).status, 1);
  const made = run(['keys', 'new'], root, env);
  assert.equal(made.status, 0, made.stderr);
  const shown = run(['keys', 'show'], root, env);
  assert.match(shown.stdout, /public key: [A-Za-z0-9+/=]+/);
  const init = run(['init'], root, env);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /reviewer key: [0-9a-f]{16}/);
  assert.equal(loadConfig(root).reviewers.keys.length, 1);
});

test('the argument parser and PR numbers', () => {
  assert.deepEqual(parseArgs(['merge', '12', '--dry-run', '--wait-checks', '5', '--mode=warn'], { boolean: ['dryRun'] }), { _: ['merge', '12'], dryRun: true, waitChecks: '5', mode: 'warn' });
  assert.equal(prNumber('#12'), 12);
  assert.equal(prNumber('https://github.com/o/r/pull/34/files'), 34);
  assert.throws(() => prNumber('abc'), /pull request number is required/);
});

test('the merge gate is the merge command, and ship is no longer a command', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-cmd-'));
  const help = run(['--help'], root);
  assert.match(help.stdout, /sureship merge <pr>/);
  assert.doesNotMatch(help.stdout, /sureship ship/);
  const old = run(['ship', '1'], root);
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /unknown command "ship"/);
});

test('gates refuses --base with no value, --pr with --base, and a shallow clone with no shared commit', async () => {
  const { root } = repo();
  let r = run(['gates', '--base'], root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--base needs a value/);
  r = run(['gates', '--pr', '7', '--base', 'main'], root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /use --pr or --base, not both/);

  // a depth-1 clone: origin/main is there, the commit it shares with HEAD is not
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const clone = mkdtempSync(join(tmpdir(), 'sureship-shallow-'));
  g(clone, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${root}`, '.');
  await assert.rejects(runGatesCommand({ root: clone, config: loadConfig(clone), log: () => {} }), /no commit that origin\/main and HEAD share[\s\S]*git fetch --unshallow/);
});
