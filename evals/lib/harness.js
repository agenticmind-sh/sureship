// The eval harness: a throwaway world per project (a temp HOME with a reviewer key made at run
// time, a bare `origin`, a fake GitHub on 127.0.0.1), a runner for the real CLI as a subprocess,
// and a record of expectations: each one passes or fails with the reason.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSigningKey } from '../../src/signing.js';
import { FakeGitHub } from './fake-github.js';

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CLI = join(REPO_ROOT, 'src/cli.js');
export const ACTION = join(REPO_ROOT, 'src/action.js');

/** Who did a step: the CLI as an agent or person runs it, a person (the harness stands in), or the harness itself. */
export const BY = Object.freeze({ cli: 'cli', person: 'person', github: 'github', harness: 'harness' });

/** Stopped a project's run: a step it depends on failed. */
class Abort extends Error {}

// commands whose first argument is a subcommand: `rules check`, `review submit`, `retro accept`
const SUBCOMMANDS = new Set(['rules', 'concept', 'spec', 'claims', 'build', 'fix', 'investigate', 'review', 'lessons', 'work', 'keys']);

/** The command an expectation exercises, such as "sureship review submit", for coverage counts. */
export function commandOf(args) {
  const [cmd, sub] = args;
  if (SUBCOMMANDS.has(cmd) || (cmd === 'retro' && ['accept', 'reject'].includes(sub))) return `sureship ${cmd} ${sub}`;
  return `sureship ${cmd}`;
}

export class World {
  /** name: the project. repo: owner/name the fake GitHub serves. */
  constructor(name, { repo = `eval/${name}`, keep = false } = {}) {
    this.name = name;
    this.repo = repo;
    this.keep = keep;
    this.results = [];
    this.steps = [];
    this.started = Date.now();
    this.tmp = mkdtempSync(join(tmpdir(), `sureship-eval-${name}-`));
    this.home = join(this.tmp, 'home');
    this.root = join(this.tmp, 'work');
    this.bare = join(this.tmp, 'origin.git');
    mkdirSync(join(this.home, '.config'), { recursive: true });
    mkdirSync(this.root, { recursive: true });
    writeFileSync(join(this.home, '.gitconfig'), '');
    this.env = {
      PATH: [dirname(process.execPath), process.env.PATH || '/usr/bin:/bin'].join(delimiter),
      HOME: this.home,
      XDG_CONFIG_HOME: join(this.home, '.config'),
      GIT_CONFIG_GLOBAL: join(this.home, '.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Dev Agent',
      GIT_AUTHOR_EMAIL: 'dev@example.invalid',
      GIT_COMMITTER_NAME: 'Dev Agent',
      GIT_COMMITTER_EMAIL: 'dev@example.invalid',
      LANG: 'C.UTF-8',
      // npm's update check would reach the registry on every gate run: the evals stay offline
      NO_UPDATE_NOTIFIER: '1',
      // a bug in Sureship prints its stack, so a crash never passes for a refusal
      SURESHIP_DEBUG: '1',
      npm_config_update_notifier: 'false',
      TZ: 'UTC',
      NO_COLOR: '1',
      GITHUB_REPOSITORY: repo,
      GITHUB_TOKEN: 'eval-dummy-token',
    };
  }

  // ---- setup ----------------------------------------------------------------------

  /** The reviewer key, made now with the product's own generateSigningKey, in this world's temp HOME only. */
  makeKey() {
    const k = generateSigningKey();
    const dir = join(this.env.XDG_CONFIG_HOME, 'sureship');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'signing-key.pem');
    writeFileSync(file, k.privatePem, { mode: 0o600 });
    chmodSync(file, 0o600);
    this.keyId = k.keyId;
    return k.keyId;
  }

  /** The project's git repo on main, pushed to a bare origin, and the fake GitHub serving it. */
  async startGitHub() {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', this.bare], { env: this.env });
    this.git(this.root, 'init', '-q', '-b', 'main');
    this.git(this.root, 'config', 'user.name', 'Dev Agent');
    this.git(this.root, 'config', 'user.email', 'dev@example.invalid');
    this.git(this.root, 'remote', 'add', 'origin', this.bare);
    this.gh = new FakeGitHub({ bare: this.bare, repo: this.repo, env: this.env });
    this.env.GITHUB_API_URL = await this.gh.start();
  }

  async close() {
    await this.gh?.stop();
    if (!this.keep) rmSync(this.tmp, { recursive: true, force: true });
  }

  // ---- git and files ----------------------------------------------------------------

  git(cwd, ...args) {
    return execFileSync('git', args, { cwd, env: this.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
  }

  commitAll(cwd, message) {
    this.git(cwd, 'add', '-A');
    this.git(cwd, 'commit', '-q', '-m', message);
    return this.git(cwd, 'rev-parse', 'HEAD');
  }

  write(cwd, rel, text) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  }

  read(cwd, rel) {
    return readFileSync(join(cwd, rel), 'utf8');
  }

  /** Bring the main checkout to origin/main, as `git pull` does after a merge. */
  syncMain() {
    this.git(this.root, 'fetch', '-q', 'origin');
    this.git(this.root, 'reset', '-q', '--hard', 'origin/main');
    return this.git(this.root, 'rev-parse', 'HEAD');
  }

  // ---- running the CLI --------------------------------------------------------------

  /** Run a command as a subprocess with this world's environment. Returns { code, out, err, ms }. */
  spawn(file, args, { cwd = this.root, env = {} } = {}) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [file, ...args], { cwd, env: { ...this.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - started }));
    });
  }

  /**
   * `sureship <args>` as an agent or person runs it in a terminal (stdin is not a TTY).
   * With `code`, records an expectation that it exits so, and that its output matches `match`.
   */
  async cli(stage, what, args, { cwd = this.root, code = 0, match = null, by = BY.cli, must = false } = {}) {
    const r = await this.spawn(CLI, args, { cwd });
    this.steps.push({ cmd: `sureship ${args.join(' ')}`, ms: r.ms });
    const text = `${r.out}\n${r.err}`;
    const codeOk = code === 'nonzero' ? r.code !== 0 : r.code === code;
    const matchOk = !match || match.test(text);
    // a refusal counts only when it says why: a crash that happens to exit non-zero is no refusal
    const refusal = code !== 0;
    const crashed = /\n\s+at .+:\d+:\d+\)?\n|node:internal\//.test(text);
    const saysWhy = !refusal || Boolean(match);
    let why = `exit ${r.code}`;
    if (!codeOk) why += `, expected ${code}`;
    if (!matchOk) why += `; output doesn't match ${match}`;
    if (crashed) why += '; it crashed with a stack trace';
    if (!saysWhy) why += '; a refusal needs a match on what it says';
    if (!codeOk || !matchOk || crashed || !saysWhy) why += `: ${firstLines(text)}`;
    else why += match ? `, says ${quote(text, match)}` : '';
    this.expect(stage, `${what} (\`sureship ${args.join(' ')}\`)`, codeOk && matchOk && !crashed && saysWhy, why, { by, ms: r.ms, must, command: commandOf(args), refusal });
    return r;
  }

  /** The GitHub workflow's run on a pull request, as GitHub would start it: src/action.js with an event file. */
  async action(number) {
    const event = join(this.tmp, `event-${number}-${Date.now()}.json`);
    writeFileSync(event, JSON.stringify({ pull_request: { number } }));
    const r = await this.spawn(ACTION, [], { env: { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, GITHUB_ACTIONS: 'true' } });
    this.steps.push({ cmd: `action #${number}`, ms: r.ms });
    if (r.code !== 0) throw new Abort(`the workflow stand-in failed on #${number}: ${firstLines(r.out + r.err)}`);
    const pr = this.gh.pull(number);
    return this.gh.status(pr.headSha, 'sureship/verdict');
  }

  /** The workflow runs, and the sureship/verdict status it posts has this state and description. */
  async checkIs(stage, what, number, state, match = null) {
    const s = await this.action(number);
    const ok = s && s.state === state && (!match || match.test(s.description));
    this.expect(stage, `${what} (the sureship/verdict check on #${number})`, ok, s ? `${s.state}: ${s.description}` : 'no status was posted', { by: BY.github, command: 'the sureship/verdict check', refusal: state !== 'success' });
    return s;
  }

  // ---- expectations ------------------------------------------------------------------

  /** Record an expectation. A failed `must` expectation stops the project's run. */
  expect(stage, what, ok, why = '', { by = BY.harness, ms = null, must = false, command = null, refusal = false } = {}) {
    this.results.push({ project: this.name, stage, what, ok: Boolean(ok), why, by, ms, command, refusal });
    if (!ok && must) throw new Abort(`${stage}: ${what}`);
    return Boolean(ok);
  }

  /** Run the project's scenario, catching a stop or a crash as a failed expectation. */
  async run(scenario) {
    try {
      await scenario(this);
      this.expect('harness', 'the fake GitHub was asked only for endpoints it implements', !this.gh?.unhandled.length, this.gh?.unhandled.length ? `not implemented: ${[...new Set(this.gh.unhandled)].join(', ')}` : `${this.gh?.requests.length ?? 0} requests answered`);
    } catch (e) {
      if (!(e instanceof Abort)) this.results.push({ project: this.name, stage: 'harness', what: 'the scenario ran to its end', ok: false, why: `crashed: ${e.stack || e.message}`, by: BY.harness, ms: null, command: null, refusal: false });
      else this.results.push({ project: this.name, stage: 'harness', what: 'the scenario ran to its end', ok: false, why: `stopped after a failed step: ${e.message}`, by: BY.harness, ms: null, command: null, refusal: false });
    } finally {
      this.ms = Date.now() - this.started;
      await this.close();
    }
    return { project: this.name, ms: this.ms, results: this.results, slowest: [...this.steps].sort((a, b) => b.ms - a.ms).slice(0, 3) };
  }
}

/** A person's answers at a terminal, one per prompt, for the commands that ask (rules confirm, concept confirm). */
export function answers(...lines) {
  const left = [...lines];
  return async () => left.shift() ?? '';
}

function firstLines(text, n = 3) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n).join(' | ').slice(0, 400);
}

function quote(text, re) {
  const m = re.exec(text);
  if (!m) return '';
  const line = text.slice(text.lastIndexOf('\n', m.index) + 1).split('\n')[0].trim();
  return `"${line.slice(0, 160)}"`;
}

export { Abort };
