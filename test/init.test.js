import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { detect, detectNodeRunner, MAX_SUBFOLDER_PROJECTS } from '../src/detect.js';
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

// ---- projects one folder down ---------------------------------------------------------------

test('a Go root with a pnpm app in web/ gets web gates that run in web/ and only for web/**', () => {
  const root = tmp({
    'go.mod': 'module x',
    'web/package.json': { scripts: { lint: 'eslint .', test: 'vitest run', typecheck: 'tsc --noEmit' } },
    'web/pnpm-lock.yaml': '',
  });
  const d = detect(root);
  assert.deepEqual(d.stacks, ['go', 'node (pnpm) in web/']);
  assert.deepEqual(d.gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test', 'web-typecheck', 'web-lint', 'web-test']);
  assert.deepEqual(d.gates.slice(3), [
    { name: 'web-typecheck', run: 'pnpm --dir web run typecheck', paths: ['web/**'] },
    { name: 'web-lint', run: 'pnpm --dir web run lint', paths: ['web/**'] },
    { name: 'web-test', run: 'pnpm --dir web test', paths: ['web/**'] },
  ]);
  const lines = [];
  runInit(root, { dryRun: true, log: (l) => lines.push(l) });
  assert.match(lines[0], /^sureship init: go, node \(pnpm\) in web\/;/);
});

test('each runner gets a command that works from the repo root, and other stacks run inside the folder', () => {
  const pkg = { scripts: { build: 'x', test: 'y' } };
  const runs = (files) => detect(tmp(files)).gates.map((g) => g.run);
  assert.deepEqual(runs({ 'app/package.json': pkg }), ['npm --prefix app run build', 'npm --prefix app test']);
  assert.deepEqual(runs({ 'app/package.json': pkg, 'app/yarn.lock': '' }), ['cd app && yarn run build', 'cd app && yarn run test']);
  assert.deepEqual(runs({ 'app/package.json': pkg, 'app/bun.lock': '' }), ['cd app && bun run build', 'cd app && bun run test']);
  const go = detect(tmp({ 'svc/go.mod': 'module x' })).gates[0];
  assert.deepEqual(go, { name: 'svc-go-build', run: 'cd svc && go build ./...', paths: ['svc/**/*.go', 'svc/go.mod', 'svc/go.sum'] });
  assert.deepEqual(detect(tmp({ 'api/pyproject.toml': '', 'api/uv.lock': '' })).gates, [{ name: 'api-pytest', run: 'cd api && uv run pytest', paths: ['api/**/*.py', 'api/pyproject.toml', 'api/requirements*.txt'] }]);
  assert.deepEqual(detect(tmp({ 'api/Gemfile': '', 'api/.rspec': '' })).gates, [{ name: 'api-rspec', run: 'cd api && bundle exec rspec', paths: ['api/**'] }]);
  assert.deepEqual(detect(tmp({ 'core/Cargo.toml': '' })).stacks, ['rust in core/']);
});

test('a package with no lock file of its own uses the root workspace runner, and the root lock file runs its gates', () => {
  const d = detect(tmp({ 'package.json': { scripts: { test: 'pnpm -r test' } }, 'pnpm-lock.yaml': '', 'web/package.json': { scripts: { lint: 'eslint .' } } }));
  assert.deepEqual(d.stacks, ['node (pnpm)', 'node (pnpm) in web/']);
  assert.deepEqual(d.gates[1], { name: 'web-lint', run: 'pnpm --dir web run lint', paths: ['web/**', 'pnpm-lock.yaml'] });
});

test('dependencies, test-only packages, dot folders and the root build\'s own modules get no gates', () => {
  const pkg = { scripts: { test: 'x' } };
  const d = detect(tmp({
    'go.mod': 'module x',
    'node_modules/left-pad/package.json': pkg,
    'e2e/package.json': pkg,
    'tests/package.json': pkg,
    'cypress/package.json': pkg,
    'examples/demo/package.json': pkg,
    'docs/package.json': pkg,
    '.github/package.json': pkg,
    '_tools/package.json': pkg,
    'web/src/app/package.json': pkg, // two levels down: never looked at
  }));
  assert.deepEqual(d.stacks, ['go']);
  assert.deepEqual(d.gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test']);
  // a crate in the root's Cargo workspace and a module of the root's Maven build are built by the root
  assert.deepEqual(detect(tmp({ 'Cargo.toml': '[workspace]\nmembers = ["core"]', 'core/Cargo.toml': '' })).stacks, ['rust']);
  assert.deepEqual(detect(tmp({ 'pom.xml': '', 'api/pom.xml': '' })).stacks, ['java (maven)']);
});

test('root-only projects get exactly the gates they got before', () => {
  for (const files of [
    { 'package.json': { scripts: { lint: 'eslint .', test: 'jest' } }, 'yarn.lock': '' },
    { 'go.mod': 'module x', 'internal/x.go': 'package x', 'cmd/server/main.go': 'package main' },
    { 'pyproject.toml': '', 'poetry.lock': '', 'src/app.py': '' },
  ]) {
    const d = detect(tmp(files));
    assert.equal(d.stacks.some((s) => s.includes(' in ')), false, d.stacks.join(', '));
    assert.equal(d.gates.some((g) => g.run.includes('cd ') || g.run.includes('--dir') || g.run.includes('--prefix')), false);
    assert.deepEqual(d.capped, []);
  }
  assert.deepEqual(detect(tmp({ 'package.json': { scripts: { lint: 'eslint .', test: 'jest' } }, 'yarn.lock': '' })).gates, [{ name: 'lint', run: 'yarn run lint' }, { name: 'test', run: 'yarn test' }]);
});

test('subfolder gate names never clash with the root\'s or with each other', () => {
  // a Node package in go/ with a build script would be "go-build", which the root's Go gate holds
  const d = detect(tmp({ 'go.mod': 'module x', 'go/package.json': { scripts: { build: 'x' } }, 'svc/go.mod': 'module y', 'svc/package.json': { scripts: { test: 'x' } } }));
  const names = d.gates.map((g) => g.name);
  assert.equal(new Set(names).size, names.length, names.join(', '));
  assert.deepEqual(names, ['go-build', 'go-vet', 'go-test', 'go-build-2', 'svc-test', 'svc-go-build', 'svc-go-vet', 'svc-go-test']);
  assert.equal(d.gates[3].run, 'npm --prefix go run build');
  // and the settings init writes from them are valid
  const root = tmp({ 'go.mod': 'module x', 'Web/package.json': { scripts: { test: 'x' } } });
  runInit(root, { log: () => {} });
  assert.deepEqual(loadConfig(root).gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test', 'web-test']);
});

test(`at most ${MAX_SUBFOLDER_PROJECTS} subfolders get gates, and init names the rest`, () => {
  const files = {};
  for (let i = 0; i < MAX_SUBFOLDER_PROJECTS + 2; i++) files[`pkg${i}/package.json`] = { scripts: { test: 'x' } };
  const root = tmp(files);
  const d = detect(root);
  assert.equal(d.gates.length, MAX_SUBFOLDER_PROJECTS);
  assert.deepEqual(d.capped, ['pkg8', 'pkg9']);
  const lines = [];
  runInit(root, { dryRun: true, log: (l) => lines.push(l) });
  assert.match(lines.join('\n'), /only the first 8 subfolders with a project got gates; add any you need for pkg8\/, pkg9\/ by hand/);
});
