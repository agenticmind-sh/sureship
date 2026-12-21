// Detect a project's stack and its build, test and lint commands, so `init` asks nothing.
// Each detector looks at the files in one folder and suggests gates. The repo root comes
// first; then the immediate subfolders (one level down, never deeper), so a Go service with a
// TypeScript app in web/ gets gates for both. A subfolder's gates run inside that folder, are
// named after it ("web-lint") and only run when a file under it changes ("web/**"). Folders in
// SKIP_PROJECT_DIRS are never looked in, and in a git repo a subfolder counts only through the
// files git lists, so an ignored scratch clone gets no gates. The result is only a starting
// point: the project's settings file holds the final commands.

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tryGit } from './git.js';

const has = (root, f) => existsSync(join(root, f));

function read(root, f) {
  try {
    return readFileSync(join(root, f), 'utf8');
  } catch {
    return null;
  }
}

function readJson(root, f) {
  try {
    return JSON.parse(readFileSync(join(root, f), 'utf8'));
  } catch {
    return null;
  }
}

function namesIn(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The files of one folder as the detectors see them: has(name), read(name), readJson(name), and
 * names(), the files and folders right in it.
 */
const diskView = (dir) => ({ has: (f) => has(dir, f), read: (f) => read(dir, f), readJson: (f) => readJson(dir, f), names: () => namesIn(dir) });

/**
 * A subfolder of a git repo: a name counts only when git lists it (tracked, or new and not
 * ignored), so a gitignored lock file, generated gradlew or build output is not a project marker.
 * `entries` holds the repo-relative "<folder>/<name>" entries git lists, files and folders alike.
 */
function listedView(dir, rel, entries) {
  const disk = diskView(dir);
  const seen = (f) => entries.has(`${rel}/${f}`);
  const names = () => [...entries].filter((e) => e.startsWith(`${rel}/`)).map((e) => e.slice(rel.length + 1));
  return { has: seen, read: (f) => (seen(f) ? disk.read(f) : null), readJson: (f) => (seen(f) ? disk.readJson(f) : null), names };
}

function runnerOf(at) {
  if (at.has('pnpm-lock.yaml')) return 'pnpm';
  if (at.has('yarn.lock')) return 'yarn';
  if (at.has('bun.lockb') || at.has('bun.lock')) return 'bun';
  const pkg = at.readJson('package.json');
  const pm = pkg?.packageManager?.split('@')[0];
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(pm)) return pm;
  return 'npm';
}

export function detectNodeRunner(root) {
  return runnerOf(diskView(root));
}

const NODE_SCRIPTS = [
  ['typecheck', ['typecheck', 'type-check', 'tsc', 'check-types']],
  ['lint', ['lint']],
  ['build', ['build']],
  ['test', ['test']],
];

// Lock files that tie a Node package to its package manager.
const NODE_LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'package-lock.json'];

/**
 * The package manager of the Node package in a subfolder. A package with a lock file (or a
 * packageManager field) of its own uses that. One without is most likely a member of the root's
 * workspace, so it uses the root's runner, and a change to the root's lock file runs its gates.
 */
function subfolderNodeRunner(root, at) {
  if (NODE_LOCKS.some((f) => at.has(f)) || at.readJson('package.json')?.packageManager) return { pm: runnerOf(at), lock: null };
  const rootLock = NODE_LOCKS.find((f) => has(root, f));
  if (rootLock) return { pm: detectNodeRunner(root), lock: rootLock };
  return { pm: runnerOf(at), lock: null };
}

/**
 * A script of the package in `dir`, run from the repo root. pnpm takes the folder with --dir and
 * npm with --prefix. yarn's and bun's folder options differ between their versions, so for
 * those the gate changes into the folder first, and `run` makes bun run the package's own test
 * script rather than its built-in test runner.
 */
function nodeRunIn(pm, dir, script) {
  if (pm === 'pnpm') return `pnpm --dir ${dir} ${script === 'test' ? 'test' : `run ${script}`}`;
  if (pm === 'npm') return `npm --prefix ${dir} ${script === 'test' ? 'test' : `run ${script}`}`;
  return `cd ${dir} && ${pm} run ${script}`;
}

// Like the root's Node gates, a subfolder's install nothing first: gates run on the checkout a
// person or the review machine already set up, dependencies included.
function nodeGates(root, dir = '', at = diskView(root)) {
  const pkg = at.readJson('package.json');
  if (!pkg) return null;
  const { pm, lock } = dir ? subfolderNodeRunner(root, at) : { pm: detectNodeRunner(root), lock: null };
  const scripts = pkg.scripts || {};
  const run = dir
    ? (s) => nodeRunIn(pm, dir, s)
    : (s) => (pm === 'npm' ? (s === 'test' ? 'npm test' : `npm run ${s}`) : `${pm} ${s === 'test' ? 'test' : `run ${s}`}`);
  const gates = [];
  for (const [name, candidates] of NODE_SCRIPTS) {
    const script = candidates.find((c) => scripts[c]);
    if (!script) continue;
    if (script === 'test' && /no test specified/.test(scripts.test)) continue;
    gates.push(dir ? { name, run: run(script), paths: [`${dir}/**`, ...(lock ? [lock] : [])] } : { name, run: run(script) });
  }
  return { stack: `node (${pm})`, gates };
}

function goGates(at) {
  if (!at.has('go.mod')) return null;
  return {
    stack: 'go',
    gates: [
      { name: 'go-build', run: 'go build ./...', paths: ['**/*.go', 'go.mod', 'go.sum'] },
      { name: 'go-vet', run: 'go vet ./...', paths: ['**/*.go'] },
      { name: 'go-test', run: 'go test ./...', paths: ['**/*.go', 'go.mod', 'go.sum'] },
    ],
  };
}

function rustGates(at) {
  if (!at.has('Cargo.toml')) return null;
  return {
    stack: 'rust',
    gates: [
      { name: 'cargo-build', run: 'cargo build --all-targets', paths: ['**/*.rs', '**/Cargo.toml', 'Cargo.lock'] },
      { name: 'cargo-test', run: 'cargo test', paths: ['**/*.rs', '**/Cargo.toml', 'Cargo.lock'] },
    ],
  };
}

const isPythonProject = (at) => at.has('pyproject.toml') || at.has('requirements.txt') || at.has('setup.py');

/** The prefix pytest runs with in a Python project, and the lock file that picks it. */
function pythonRunner(at) {
  if (at.has('uv.lock')) return { prefix: 'uv run ', lock: 'uv.lock' };
  if (at.has('poetry.lock')) return { prefix: 'poetry run ', lock: 'poetry.lock' };
  return { prefix: '', lock: null };
}

/**
 * Signs that a subfolder's Python code has tests for pytest to find. Without any, pytest
 * collects nothing and exits 5, so a gate there would block the first change to a script in
 * a folder such as scripts/ or infra/ that only has a requirements.txt.
 */
function hasPythonTests(at) {
  if (at.has('tests') || at.has('test') || at.has('conftest.py') || at.has('pytest.ini')) return true;
  if (at.names().some((n) => /^test_.*\.py$/.test(n) || /_test\.py$/.test(n))) return true;
  if (/^\s*\[pytest\]/m.test(at.read('tox.ini') || '')) return true;
  if (/^\s*\[tool:pytest\]/m.test(at.read('setup.cfg') || '')) return true;
  return /^\s*\[tool\.pytest/m.test(at.read('pyproject.toml') || '');
}

/**
 * The member and exclude patterns of a root pyproject.toml's [tool.uv.workspace] table, as
 * written. Comments are dropped first, so a commented-out member doesn't count.
 */
function uvWorkspace(text) {
  const table = /^\s*\[tool\.uv\.workspace\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text);
  if (!table) return { members: [], exclude: [] };
  const body = table[1].split('\n').map((l) => l.replace(/#.*$/, '')).join('\n');
  const list = (key) => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(body);
    return m ? [...m[1].matchAll(/["']([^"'\n]+)["']/g)].map((x) => x[1].replace(/^\.\//, '').replace(/\/+$/, '')) : [];
  };
  return { members: list('members'), exclude: list('exclude') };
}

/** Whether the root's uv workspace takes in a folder one level down: a member, not excluded. */
function uvMember(text, dir) {
  const { members, exclude } = uvWorkspace(text);
  return members.some((m) => memberMatches(m, dir)) && !exclude.some((m) => memberMatches(m, dir));
}

/** Whether a uv member pattern ("api", "packages/*", "*") names a folder one level down. */
function memberMatches(pattern, dir) {
  if (pattern === dir) return true;
  if (!/^[^/]*\*[^/]*$/.test(pattern)) return false; // a pattern for a deeper folder never names this one
  const re = new RegExp(`^${pattern.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
  return re.test(dir);
}

/**
 * At the root a Python project always gets pytest, as it always has. In a subfolder it needs
 * test evidence (hasPythonTests). A subfolder with no uv.lock or poetry.lock of its own, under a
 * root that has one, usually has no environment of its own, so a bare `pytest` is not on the
 * PATH. It runs with the root's runner only where that runner really reaches the root's
 * environment from inside the folder:
 * - the folder has no pyproject.toml of its own (a requirements.txt and tests): `uv run` and
 *   `poetry run` walk up to the root project;
 * - or the root is a uv workspace that lists the folder in [tool.uv.workspace] members.
 * A folder with its own pyproject.toml is a separate project to both tools otherwise (and to uv
 * when the workspace excludes it): Poetry has
 * no workspaces and makes a new, empty environment for it, and a plain uv project does the same,
 * so `pytest` isn't found and the gate fails on every pull request. Such a folder gets no gate;
 * the person adds one that fits how they install it. A change to the root's lock file runs the
 * gates that use the root's runner.
 */
function pythonGates(at, root = null, dir = '') {
  if (!isPythonProject(at)) return null;
  if (root && !hasPythonTests(at)) return null;
  let { prefix, lock } = pythonRunner(at);
  let rootLock = null;
  if (root && !lock) {
    const top = diskView(root);
    const above = isPythonProject(top) ? pythonRunner(top) : { lock: null };
    if (above.lock) {
      const ownProject = at.has('pyproject.toml');
      if (ownProject && !(above.lock === 'uv.lock' && uvMember(top.read('pyproject.toml') || '', dir))) return null;
      ({ prefix, lock: rootLock } = above);
    }
  }
  const gate = { name: 'pytest', run: `${prefix}pytest`, paths: ['**/*.py', 'pyproject.toml', 'requirements*.txt'] };
  if (rootLock) gate.rootPaths = [rootLock];
  return { stack: `python${prefix ? ` (${prefix.split(' ')[0]})` : ''}`, gates: [gate] };
}

function javaGates(at) {
  if (at.has('gradlew')) return { stack: 'java (gradle)', gates: [{ name: 'gradle-check', run: './gradlew check' }] };
  if (at.has('pom.xml')) return { stack: 'java (maven)', gates: [{ name: 'maven-verify', run: at.has('mvnw') ? './mvnw -B verify' : 'mvn -B verify' }] };
  return null;
}

// The names rake looks for its task file under.
const RAKEFILES = ['Rakefile', 'rakefile', 'Rakefile.rb', 'rakefile.rb'];

function rubyGates(at, root = null) {
  if (!at.has('Gemfile')) return null;
  if (at.has('.rspec') || at.has('spec')) return { stack: 'ruby', gates: [{ name: 'rspec', run: 'bundle exec rspec' }] };
  // At the root a Gemfile alone still gets `rake test`, as it always has. In a subfolder a
  // Gemfile is often only a tool's (CocoaPods, fastlane), so `rake test` there needs a Rakefile.
  if (root && !RAKEFILES.some((f) => at.has(f))) return null;
  return { stack: 'ruby', gates: [{ name: 'rake-test', run: 'bundle exec rake test' }] };
}

/**
 * A detector that reads its own folder, made to work in a subfolder too: there it is also
 * given the repo root, its commands run from inside the folder, and its paths are taken
 * relative to it (a gate with no paths gets the whole folder). A gate's rootPaths, such as the
 * root's lock file, are added as they are.
 */
const inFolder = (detectIn) => (root, dir = '', at = diskView(root)) => {
  const found = detectIn(at, dir ? root : null, dir);
  if (!found || !dir) return found;
  return {
    stack: found.stack,
    gates: found.gates.map((g) => ({
      name: g.name,
      run: `cd ${dir} && ${g.run}`,
      paths: [...(g.paths ? g.paths.map((p) => `${dir}/${p}`) : [`${dir}/**`]), ...(g.rootPaths || [])],
    })),
  };
};

const DETECTORS = [nodeGates, inFolder(goGates), inFolder(rustGates), inFolder(pythonGates), inFolder(javaGates), inFolder(rubyGates)];

/**
 * Subfolders init never looks in for a project of their own. This list is detect.js's alone:
 * src/draft.js keeps its own, different list of folders to leave out when it reads the code.
 * - dependencies and build output, vendored, sample and fixture code, and docs;
 * - test-only packages: an e2e/ Playwright package tests the app; it is not an app;
 * - the platform folders of a mobile or desktop app (Flutter, React Native and the like). Their
 *   Gradle wrapper, Podfile or Gemfile build or sign the app around the code at the root and
 *   need an Android SDK, Xcode or CocoaPods: a gate there would fail on every review machine
 *   without them, and so block every merge.
 * Folders whose name starts with a dot or `_`, or holds anything but letters, digits, `.`, `_`
 * and `-`, are skipped too, so a folder name always goes into a gate's command and paths as it
 * is; detect() reports those that hold a project, so init can name them.
 */
export const SKIP_PROJECT_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'target', 'third_party', 'testdata', 'fixtures', 'examples', 'docs',
  'e2e', 'test', 'tests', '__tests__', 'cypress', 'playwright',
  'android', 'ios', 'macos', 'windows', 'linux',
]);

// At most this many subfolders get gates, in name order, so a monorepo with dozens of packages
// doesn't get a hundred gates. The rest are listed in `capped` for a person to add by hand.
export const MAX_SUBFOLDER_PROJECTS = 8;

const SAFE_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/**
 * What git lists one level into each subfolder, or null when root is not the top of a git repo:
 * `entries`, the "<folder>/<name>" files and folders, and `dirs`, the folders. Tracked files and
 * new files git doesn't ignore count. The pathspecs keep the list short in a large repo: the
 * files right in each folder, plus the files right in its spec/, test/ and tests/, which is
 * enough to show those folders are there (for the rspec and pytest checks) without listing
 * whole test trees. A test folder that holds only folders is not seen; one almost always has
 * a file at its top (spec_helper.rb, __init__.py, conftest.py).
 */
function gitListed(root) {
  const top = tryGit(['rev-parse', '--show-toplevel'], root);
  if (!top || !samePath(top, root)) return null;
  const out = tryGit(['ls-files', '-co', '--exclude-standard', '-z', '--', ':(glob)*/*', ':(glob)*/spec/*', ':(glob)*/test/*', ':(glob)*/tests/*'], root);
  if (out == null) return null;
  const entries = new Set();
  const dirs = new Set();
  for (const f of out.split('\0')) {
    const parts = f.split('/');
    if (parts.length < 2) continue;
    dirs.add(parts[0]);
    entries.add(`${parts[0]}/${parts[1]}`);
  }
  return { entries, dirs };
}

/**
 * The immediate subfolders init looks in, in name order: `folders`, whose name can go into a
 * command as it is, and `unsafe`, whose name can't. Links are never followed, and in a git repo
 * a folder counts only when git lists a file in it.
 */
function subfolders(root, listed) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { folders: [], unsafe: [] };
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && e.name !== '.git' && !SKIP_PROJECT_DIRS.has(e.name.toLowerCase()) && (!listed || listed.dirs.has(e.name)))
    .map((e) => e.name)
    .sort();
  return { folders: dirs.filter((d) => SAFE_DIR.test(d)), unsafe: dirs.filter((d) => !SAFE_DIR.test(d)) };
}

/** The subfolders the root's own Java build names: its Gradle settings' includes and its Maven modules. */
function rootJavaModules(root) {
  const mods = new Set();
  for (const f of ['settings.gradle', 'settings.gradle.kts']) {
    const text = (read(root, f) || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // include ':app', ':lib:core' / include("app") / include(\n":app",\n":lib"\n), never
    // includeBuild, whose checks the root's `./gradlew check` doesn't run.
    const calls = [...text.matchAll(/\binclude\s*\(([^)]*)\)/g), ...text.matchAll(/^[ \t]*include[ \t]+([^(\n][^\n]*)$/gm)];
    for (const [, args] of calls) for (const [, name] of args.matchAll(/["']([^"']+)["']/g)) mods.add(name.replace(/^:/, '').split(':')[0]);
  }
  const pom = (read(root, 'pom.xml') || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const [, name] of pom.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) mods.add(name.replace(/^\.\//, '').replace(/\/?pom\.xml$/, '').split('/')[0]);
  return mods;
}

/**
 * Returns { stacks: [names], gates: [gate], capped: [folders], skipped: [{ dir, why }] } with
 * unique gate names. The root's projects come first, exactly as before subfolders were looked
 * at; then each subfolder's, named "<stack> in <folder>/", with gate names that start with the
 * folder's name. A subfolder counts only when it would get at least one gate. A project the
 * root's own build covers gets none: a crate in the root's Cargo workspace, or a module the
 * root's Gradle settings include or its Maven pom lists. `skipped` lists the subfolders that
 * hold a project but got no gates because of their name (why: "name").
 */
export function detect(root) {
  const stacks = [];
  const gates = [];
  const names = new Set();
  for (const d of DETECTORS) {
    const found = d(root);
    if (!found) continue;
    stacks.push(found.stack);
    for (const g of found.gates) {
      if (names.has(g.name)) continue;
      names.add(g.name);
      gates.push(g);
    }
  }
  const listed = gitListed(root);
  let javaModules = null;
  const coveredByRoot = (dir, stack) => {
    if (stack === 'rust') return /^\s*\[workspace\]/m.test(read(root, 'Cargo.toml') || '');
    if (stack.startsWith('java')) return (javaModules ??= rootJavaModules(root)).has(dir);
    return false;
  };
  const projectsIn = (dir) => {
    const at = listed ? listedView(join(root, dir), dir, listed.entries) : diskView(join(root, dir));
    return DETECTORS.map((d) => d(root, dir, at)).filter((f) => f && f.gates.length && !coveredByRoot(dir, f.stack));
  };
  const { folders, unsafe } = subfolders(root, listed);
  const skipped = unsafe.filter((dir) => projectsIn(dir).length).map((dir) => ({ dir, why: 'name' }));
  const capped = [];
  let count = 0;
  for (const dir of folders) {
    const found = projectsIn(dir);
    if (!found.length) continue;
    if (count >= MAX_SUBFOLDER_PROJECTS) {
      capped.push(dir);
      continue;
    }
    count++;
    for (const f of found) {
      stacks.push(`${f.stack} in ${dir}/`);
      for (const g of f.gates) {
        const base = `${dir.toLowerCase()}-${g.name}`;
        let name = base;
        for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
        names.add(name);
        gates.push({ ...g, name });
      }
    }
  }
  return { stacks, gates, capped, skipped };
}
