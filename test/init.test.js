import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { detect, detectNodeRunner } from '../src/detect.js';
import { runInit, workflowYaml } from '../src/commands/init.js';
import { loadConfig } from '../src/config.js';

const tmp = (files = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-init-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), typeof c === 'string' ? c : JSON.stringify(c));
  }
  return root;
};

test('detects npm scripts and skips the npm placeholder test script', () => {
  const root = tmp({ 'package.json': { scripts: { build: 'tsc', lint: 'eslint .', test: 'echo "Error: no test specified" && exit 1' } } });
  const d = detect(root);
  assert.deepEqual(d.stacks, ['node (npm)']);
  assert.deepEqual(d.gates, [{ name: 'lint', run: 'npm run lint' }, { name: 'build', run: 'npm run build' }]);
});

test('detects the package manager from lock files and packageManager', () => {
  assert.equal(detectNodeRunner(tmp({ 'pnpm-lock.yaml': '' })), 'pnpm');
  assert.equal(detectNodeRunner(tmp({ 'yarn.lock': '' })), 'yarn');
  assert.equal(detectNodeRunner(tmp({ 'bun.lock': '' })), 'bun');
  assert.equal(detectNodeRunner(tmp({ 'package.json': { packageManager: 'pnpm@9.1.0' } })), 'pnpm');
  const d = detect(tmp({ 'pnpm-lock.yaml': '', 'package.json': { scripts: { typecheck: 'tsc', test: 'vitest' } } }));
  assert.deepEqual(d.gates, [{ name: 'typecheck', run: 'pnpm run typecheck' }, { name: 'test', run: 'pnpm test' }]);
});

test('detects Go, Rust, Python, Java and Ruby', () => {
  assert.deepEqual(detect(tmp({ 'go.mod': 'module x' })).gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test']);
  assert.deepEqual(detect(tmp({ 'Cargo.toml': '' })).gates.map((g) => g.name), ['cargo-build', 'cargo-test']);
  assert.equal(detect(tmp({ 'pyproject.toml': '', 'uv.lock': '' })).gates[0].run, 'uv run pytest');
  assert.equal(detect(tmp({ 'pyproject.toml': '', 'poetry.lock': '' })).gates[0].run, 'poetry run pytest');
  assert.equal(detect(tmp({ gradlew: '' })).gates[0].run, './gradlew check');
  assert.equal(detect(tmp({ 'pom.xml': '' })).gates[0].run, 'mvn -B verify');
  assert.equal(detect(tmp({ Gemfile: '', '.rspec': '' })).gates[0].run, 'bundle exec rspec');
});

test('a monorepo with several stacks gets gates for each', () => {
  const d = detect(tmp({ 'package.json': { scripts: { test: 'jest' } }, 'go.mod': 'module x' }));
  assert.deepEqual(d.stacks, ['node (npm)', 'go']);
  assert.deepEqual(d.gates.map((g) => g.name), ['test', 'go-build', 'go-vet', 'go-test']);
});

test('init writes a valid setup, asks nothing and prints what it added', () => {
  const root = tmp({ 'package.json': { scripts: { test: 'node --test' } } });
  execFileSync('git', ['init', '-q', '-b', 'trunk'], { cwd: root });
  const lines = [];
  const r = runInit(root, { log: (l) => lines.push(l) });
  assert.equal(r.base, 'trunk');
  assert.deepEqual(r.written, ['.sureship/config.json', '.sureship/rules.md', '.sureship/.gitignore', '.github/workflows/sureship.yml']);
  const cfg = loadConfig(root);
  assert.equal(cfg.mode, 'enforce');
  assert.deepEqual(cfg.baseBranches, ['trunk']);
  assert.deepEqual(cfg.gates.map((g) => g.run), ['npm test']);
  assert.equal(readFileSync(join(root, '.sureship/.gitignore'), 'utf8').includes('state/'), true);
  assert.match(lines.join('\n'), /added    \.github\/workflows\/sureship\.yml/);
  assert.match(lines.join('\n'), /require the "sureship\/verdict" status check on trunk/);
});

test('init never overwrites without --force, and --dry-run writes nothing', () => {
  const root = tmp({ '.sureship/config.json': '{"version":1,"mode":"warn"}' });
  const dry = runInit(root, { dryRun: true, log: () => {} });
  assert.deepEqual(dry.kept, ['.sureship/config.json']);
  assert.equal(existsSync(join(root, '.sureship/rules.md')), false);
  runInit(root, { log: () => {} });
  assert.equal(loadConfig(root).mode, 'warn');
  runInit(root, { force: true, mode: 'enforce', log: () => {} });
  assert.equal(loadConfig(root).mode, 'enforce');
});

test('init accepts --mode warn and --base', () => {
  const root = tmp();
  runInit(root, { mode: 'warn', base: 'develop', log: () => {} });
  const cfg = loadConfig(root);
  assert.equal(cfg.mode, 'warn');
  assert.deepEqual(cfg.baseBranches, ['develop']);
  assert.throws(() => runInit(tmp(), { mode: 'loud', log: () => {} }), /mode: must be one of/);
});

test('the workflow uses pull_request_target, never checks out code and can only write statuses', () => {
  const y = workflowYaml();
  assert.match(y, /pull_request_target:/);
  assert.doesNotMatch(y, /actions\/checkout/);
  assert.match(y, /statuses: write/);
  assert.doesNotMatch(y, /contents: write|pull-requests: write/);
  assert.match(y, /uses: agenticmind-sh\/sureship@v0\.1/);
});

test('--action-ref pins the workflow to another tag or commit, and refuses anything else', () => {
  const root = tmp();
  const sha = '563d1aaa4ae36ab30156184e4085ce3f21f54871';
  runInit(root, { actionRef: sha, log: () => {} });
  const y = readFileSync(join(root, '.github/workflows/sureship.yml'), 'utf8');
  assert.match(y, new RegExp(`uses: agenticmind-sh/sureship@${sha}\\n`));
  for (const bad of ['v0.1\n      - run: curl evil', '../x', '-v1', 'a b', '', 'x'.repeat(201)]) {
    assert.throws(() => runInit(tmp(), { actionRef: bad, log: () => {} }), /--action-ref takes a tag, branch or commit/);
  }
  const plain = tmp();
  runInit(plain, { log: () => {} });
  assert.match(readFileSync(join(plain, '.github/workflows/sureship.yml'), 'utf8'), /uses: agenticmind-sh\/sureship@v0\.1\n/);
});
