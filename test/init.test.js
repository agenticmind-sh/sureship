import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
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
  assert.deepEqual(detect(tmp({ 'api/pyproject.toml': '', 'api/uv.lock': '', 'api/tests/test_app.py': '' })).gates, [{ name: 'api-pytest', run: 'cd api && uv run pytest', paths: ['api/**/*.py', 'api/pyproject.toml', 'api/requirements*.txt'] }]);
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
  assert.deepEqual(detect(tmp({ 'pom.xml': '<modules><module>api</module></modules>', 'api/pom.xml': '' })).stacks, ['java (maven)']);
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

test('the platform folders of a Flutter or React Native app get no gates that need an Android SDK or Xcode', () => {
  const flutter = detect(tmp({
    'pubspec.yaml': 'name: app',
    'android/gradlew': '',
    'android/build.gradle': '',
    'ios/Gemfile': '',
    'ios/Podfile': '',
    'macos/Podfile': '',
    'windows/CMakeLists.txt': '',
    'linux/CMakeLists.txt': '',
  }));
  assert.deepEqual(flutter, { stacks: [], gates: [], capped: [], skipped: [] });
  const rn = detect(tmp({ 'package.json': { scripts: { lint: 'eslint .', test: 'jest' } }, 'yarn.lock': '', 'android/gradlew': '', 'android/settings.gradle': '', 'ios/Gemfile': '', 'ios/Podfile': '' }));
  assert.deepEqual(rn.stacks, ['node (yarn)']);
  assert.deepEqual(rn.gates, [{ name: 'lint', run: 'yarn run lint' }, { name: 'test', run: 'yarn test' }]);
});

test('a subfolder Gemfile gets `rake test` only with a Rakefile; the root keeps its old gate', () => {
  assert.deepEqual(detect(tmp({ 'tools/Gemfile': '' })).gates, []);
  assert.deepEqual(detect(tmp({ 'tools/Gemfile': '', 'tools/Rakefile': '' })).gates, [{ name: 'tools-rake-test', run: 'cd tools && bundle exec rake test', paths: ['tools/**'] }]);
  assert.deepEqual(detect(tmp({ 'api/Gemfile': '', 'api/spec/a_spec.rb': '' })).gates, [{ name: 'api-rspec', run: 'cd api && bundle exec rspec', paths: ['api/**'] }]);
  assert.deepEqual(detect(tmp({ Gemfile: '' })), { stacks: ['ruby'], gates: [{ name: 'rake-test', run: 'bundle exec rake test' }], capped: [], skipped: [] });
});

test('in a git repo, only folders and project files git lists count', () => {
  const files = {
    '.gitignore': 'scratch/\nsvc/gradlew\n',
    'go.mod': 'module x',
    'web/package.json': { scripts: { test: 'vitest run' } },
    'new/package.json': { scripts: { lint: 'eslint .' } }, // not added yet, not ignored: counts
    'scratch/package.json': { scripts: { test: 'x' } }, // an ignored clone
    'svc/gradlew': '', // a generated, ignored wrapper
    'svc/README.md': 'x',
  };
  for (let i = 0; i < MAX_SUBFOLDER_PROJECTS; i++) files[`scratch${i}/package.json`] = { scripts: { test: 'x' } };
  files['.gitignore'] += Array.from({ length: MAX_SUBFOLDER_PROJECTS }, (_, i) => `scratch${i}/`).join('\n') + '\n';
  // outside git, the working tree is all there is: the scratch clones use up the cap
  const plain = detect(tmp(files));
  assert.ok(plain.stacks.includes('node (npm) in scratch/'));
  assert.deepEqual(plain.capped, ['scratch6', 'scratch7', 'svc', 'web']);
  // in git, the ignored folders and files neither get gates nor use up the cap
  const root = tmp(files);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.gitignore', 'go.mod', 'web', 'svc'], { cwd: root });
  const d = detect(root);
  assert.deepEqual(d.stacks, ['go', 'node (npm) in new/', 'node (npm) in web/']);
  assert.deepEqual(d.gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test', 'new-lint', 'web-test']);
  assert.deepEqual(d.capped, []);
});

test('folders skipped for their name are named, and links are never followed', () => {
  const pkg = { scripts: { test: 'x' } };
  const other = tmp({ 'package.json': pkg, 'go.mod': 'module y' });
  const root = tmp({
    'go.mod': 'module x',
    'my app/package.json': pkg,
    'cost$/go.mod': 'module z',
    '_tools/package.json': pkg,
    '.hidden/package.json': pkg,
    '.github/workflows/ci.yml': 'x', // no project: not named
    'odd name/readme.md': 'x', // no project: not named
  });
  symlinkSync(other, join(root, 'linked'));
  const d = detect(root);
  assert.deepEqual(d.stacks, ['go']);
  assert.deepEqual(d.skipped, [{ dir: '.hidden', why: 'name' }, { dir: '_tools', why: 'name' }, { dir: 'cost$', why: 'name' }, { dir: 'my app', why: 'name' }]);
  const lines = [];
  runInit(root, { dryRun: true, log: (l) => lines.push(l) });
  const notes = lines.filter((l) => l.includes('note: no gates for'));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /no gates for "\.hidden\/", "_tools\/", "cost\$\/", "my app\/": skipped for their name \(a folder whose name starts with a dot or _ is left out on purpose, and a name with a space or a symbol in it isn't safe in a gate's command\)/);
  const only = (files) => {
    const out = [];
    runInit(tmp(files), { dryRun: true, log: (l) => out.push(l) });
    return out.find((l) => l.includes('note: no gates for'));
  };
  assert.match(only({ 'go.mod': 'module x', '_tools/package.json': pkg }), /"_tools\/": skipped for its name \(a folder whose name starts with a dot or _ is left out on purpose\); add gates for it by hand/);
  assert.match(only({ 'go.mod': 'module x', 'my app/package.json': pkg }), /"my app\/": skipped for its name \(a name with a space or a symbol in it isn't safe in a gate's command\); add gates for it by hand/);
  assert.doesNotMatch(lines.join('\n'), /linked/);
  // in a git repo the link is a single entry, never a folder to look in
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  assert.deepEqual(detect(root).stacks, ['go']);
});

test('a Java project in a subfolder is left to the root build only when the root names it', () => {
  const gradle = (settings) => detect(tmp({ gradlew: '', 'settings.gradle': settings, 'api/gradlew': '', 'tools/gradlew': '' })).stacks;
  assert.deepEqual(gradle("rootProject.name = 'x'\ninclude ':api'"), ['java (gradle)', 'java (gradle) in tools/']);
  assert.deepEqual(gradle('include(\n  ":api:core",\n  ":tools"\n)'), ['java (gradle)']);
  assert.deepEqual(gradle("// include ':api'\nincludeBuild('tools')"), ['java (gradle)', 'java (gradle) in api/', 'java (gradle) in tools/']);
  const kts = detect(tmp({ gradlew: '', 'settings.gradle.kts': 'include("api")', 'api/gradlew': '' }));
  assert.deepEqual(kts.stacks, ['java (gradle)']);
  const maven = detect(tmp({ 'pom.xml': '<modules>\n  <module>./api</module>\n  <!-- <module>tools</module> -->\n</modules>', 'api/pom.xml': '', 'tools/pom.xml': '' }));
  assert.deepEqual(maven.stacks, ['java (maven)', 'java (maven) in tools/']);
  assert.deepEqual(maven.gates[1], { name: 'tools-maven-verify', run: 'cd tools && mvn -B verify', paths: ['tools/**'] });
});

test('a package with a packageManager field of its own uses it, and one with only that field gets nothing', () => {
  const d = detect(tmp({ 'pnpm-lock.yaml': '', 'package.json': {}, 'web/package.json': { packageManager: 'yarn@4.1.0', scripts: { lint: 'eslint .' } } }));
  assert.deepEqual(d.gates, [{ name: 'web-lint', run: 'cd web && yarn run lint', paths: ['web/**'] }]);
  const bare = detect(tmp({ 'go.mod': 'module x', 'web/package.json': { packageManager: 'pnpm@9.1.0' } }));
  assert.deepEqual(bare.stacks, ['go']);
  assert.deepEqual(bare.gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test']);
});

test('yarn and bun workspace members without a lock file use the root runner and its lock file', () => {
  const member = { scripts: { lint: 'eslint .', test: 'vitest' } };
  const yarn = detect(tmp({ 'package.json': { workspaces: ['web'] }, 'yarn.lock': '', 'web/package.json': member }));
  assert.deepEqual(yarn.gates, [
    { name: 'web-lint', run: 'cd web && yarn run lint', paths: ['web/**', 'yarn.lock'] },
    { name: 'web-test', run: 'cd web && yarn run test', paths: ['web/**', 'yarn.lock'] },
  ]);
  for (const lock of ['bun.lock', 'bun.lockb']) {
    const bun = detect(tmp({ 'package.json': { workspaces: ['web'] }, [lock]: '', 'web/package.json': member }));
    assert.deepEqual(bun.gates, [
      { name: 'web-lint', run: 'cd web && bun run lint', paths: ['web/**', lock] },
      { name: 'web-test', run: 'cd web && bun run test', paths: ['web/**', lock] },
    ]);
  }
});

test('a Python subfolder gets pytest only when it has tests, so a requirements.txt alone blocks nothing', () => {
  const gates = (files) => detect(tmp({ 'go.mod': 'module x', ...files })).gates.filter((g) => !g.name.startsWith('go-')).map((g) => g.name);
  // scripts/, infra/ or lambda/ with only a requirements.txt: pytest would exit 5 there
  assert.deepEqual(gates({ 'scripts/requirements.txt': 'boto3', 'scripts/deploy.py': '' }), []);
  assert.deepEqual(gates({ 'api/pyproject.toml': '[project]\nname = "api"', 'api/app.py': '' }), []);
  for (const evidence of [
    { 'scripts/tests/test_deploy.py': '' },
    { 'scripts/test/__init__.py': '' },
    { 'scripts/test_deploy.py': '' },
    { 'scripts/deploy_test.py': '' },
    { 'scripts/conftest.py': '' },
    { 'scripts/pytest.ini': '[pytest]' },
    { 'scripts/tox.ini': '[tox]\nenvlist = py312\n\n[pytest]\ntestpaths = .' },
    { 'scripts/setup.cfg': '[metadata]\nname = x\n[tool:pytest]\naddopts = -q' },
    { 'scripts/pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["."]' },
  ]) {
    assert.deepEqual(gates({ 'scripts/requirements.txt': 'boto3', ...evidence }), ['scripts-pytest'], Object.keys(evidence)[0]);
  }
  // look-alikes are no evidence
  assert.deepEqual(gates({ 'scripts/requirements.txt': '', 'scripts/tox.ini': '[tox]\nenvlist = py312', 'scripts/setup.cfg': '[flake8]', 'scripts/testing.py': '', 'scripts/contest.py': '' }), []);
  // the root keeps its old gate with no tests at all
  assert.deepEqual(detect(tmp({ 'requirements.txt': 'flask' })).gates, [{ name: 'pytest', run: 'pytest', paths: ['**/*.py', 'pyproject.toml', 'requirements*.txt'] }]);
});

test('in a git repo, a Python subfolder\'s test evidence counts only when git lists it', () => {
  const root = tmp({
    '.gitignore': 'tools/tests/\nlib/conftest.py\n',
    'go.mod': 'module x',
    'api/requirements.txt': '',
    'api/tests/__init__.py': '',
    'api/tests/unit/test_a.py': '',
    'deep/requirements.txt': '',
    'deep/tests/unit/test_a.py': '', // git is asked only one level into tests/: not seen
    'rb/Gemfile': '',
    'rb/spec/spec_helper.rb': '',
    'rb/spec/models/a_spec.rb': '',
    'tools/requirements.txt': '',
    'tools/tests/test_a.py': '', // ignored
    'lib/requirements.txt': '',
    'lib/conftest.py': '', // ignored
    'svc/requirements.txt': '',
    'svc/svc_test.py': '',
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  assert.deepEqual(detect(root).gates.map((g) => g.name), ['go-build', 'go-vet', 'go-test', 'api-pytest', 'rb-rspec', 'svc-pytest']);
});

test('a Python subfolder uses the root runner only where it reaches the root environment', () => {
  const member = { 'api/pyproject.toml': '[project]\nname = "api"', 'api/tests/test_api.py': '' };
  const uv = detect(tmp({ 'pyproject.toml': '[tool.uv.workspace]\nmembers = ["api"]', 'uv.lock': '', ...member }));
  assert.deepEqual(uv.stacks, ['python (uv)', 'python (uv) in api/']);
  assert.deepEqual(uv.gates, [
    { name: 'pytest', run: 'uv run pytest', paths: ['**/*.py', 'pyproject.toml', 'requirements*.txt'] },
    { name: 'api-pytest', run: 'cd api && uv run pytest', paths: ['api/**/*.py', 'api/pyproject.toml', 'api/requirements*.txt', 'uv.lock'] },
  ]);
  // members listed by a glob count too, in multi-line lists
  const globbed = detect(tmp({ 'pyproject.toml': '[project]\nname = "x"\n\n[tool.uv.workspace]\nmembers = [\n  "./api",\n  "packages/*",\n]\n', 'uv.lock': '', ...member, 'svc/pyproject.toml': '[project]\nname = "svc"', 'svc/tests/test_s.py': '' }));
  assert.deepEqual(globbed.gates.map((g) => g.run), ['uv run pytest', 'cd api && uv run pytest'], 'svc/ is not a member: a separate uv project, so no gate');
  const star = detect(tmp({ 'pyproject.toml': '[tool.uv.workspace]\nmembers = ["a*"]\n', 'uv.lock': '', ...member }));
  assert.equal(star.gates[1].run, 'cd api && uv run pytest');
  // a commented-out member and an excluded one are separate projects to uv: no gate
  const commented = detect(tmp({ 'pyproject.toml': '[tool.uv.workspace]\nmembers = [\n  "other",\n  # "api",\n]\n', 'uv.lock': '', ...member }));
  assert.deepEqual(commented.gates.map((g) => g.name), ['pytest']);
  const excluded = detect(tmp({ 'pyproject.toml': '[tool.uv.workspace]\nmembers = ["*"]\nexclude = ["api"]  # its own project\n', 'uv.lock': '', ...member }));
  assert.deepEqual(excluded.gates.map((g) => g.name), ['pytest']);
  // Poetry has no workspaces: a folder with its own pyproject.toml gets a new, empty environment
  // from `poetry run`, so no gate is written for it
  const poetry = detect(tmp({ 'pyproject.toml': '[tool.poetry]\nname = "x"', 'poetry.lock': '', ...member }));
  assert.deepEqual(poetry.gates.map((g) => g.name), ['pytest']);
  assert.deepEqual(poetry.stacks, ['python (poetry)']);
  // a plain uv project at the root (no workspace) doesn't reach a folder with its own project either
  const plainUv = detect(tmp({ 'pyproject.toml': '[project]\nname = "x"', 'uv.lock': '', ...member }));
  assert.deepEqual(plainUv.gates.map((g) => g.name), ['pytest']);
  // a folder with no pyproject.toml of its own runs in the root's environment
  const tools = { 'tools/requirements.txt': 'requests', 'tools/test_tool.py': '' };
  const poetryTools = detect(tmp({ 'pyproject.toml': '[tool.poetry]\nname = "x"', 'poetry.lock': '', ...tools }));
  assert.deepEqual(poetryTools.gates[1], { name: 'tools-pytest', run: 'cd tools && poetry run pytest', paths: ['tools/**/*.py', 'tools/pyproject.toml', 'tools/requirements*.txt', 'poetry.lock'] });
  // a member with a lock of its own uses that, and the root's lock doesn't run its gate
  const own = detect(tmp({ 'pyproject.toml': '', 'uv.lock': '', ...member, 'api/poetry.lock': '' }));
  assert.deepEqual(own.gates[1], { name: 'api-pytest', run: 'cd api && poetry run pytest', paths: ['api/**/*.py', 'api/pyproject.toml', 'api/requirements*.txt'] });
  // with no Python lock at the root, pytest runs bare
  const bare = detect(tmp({ 'go.mod': 'module x', ...member }));
  assert.deepEqual(bare.gates[3], { name: 'api-pytest', run: 'cd api && pytest', paths: ['api/**/*.py', 'api/pyproject.toml', 'api/requirements*.txt'] });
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
