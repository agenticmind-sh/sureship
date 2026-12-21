// Detect a project's stack and its build, test and lint commands, so `init` asks nothing.
// Each detector looks at the files in one folder and suggests gates. The repo root comes
// first; then the immediate subfolders (one level down, never deeper), so a Go service with a
// TypeScript app in web/ gets gates for both. A subfolder's gates run inside that folder, are
// named after it ("web-lint") and only run when a file under it changes ("web/**"). Folders in
// SKIP_DIRS are never looked in. The result is only a starting point: the project's settings
// file holds the final commands.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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

export function detectNodeRunner(root) {
  if (has(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (has(root, 'yarn.lock')) return 'yarn';
  if (has(root, 'bun.lockb') || has(root, 'bun.lock')) return 'bun';
  const pkg = readJson(root, 'package.json');
  const pm = pkg?.packageManager?.split('@')[0];
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(pm)) return pm;
  return 'npm';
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
function subfolderNodeRunner(root, dir) {
  const at = join(root, dir);
  if (NODE_LOCKS.some((f) => has(at, f)) || readJson(at, 'package.json')?.packageManager) return { pm: detectNodeRunner(at), lock: null };
  const rootLock = NODE_LOCKS.find((f) => has(root, f));
  if (rootLock) return { pm: detectNodeRunner(root), lock: rootLock };
  return { pm: detectNodeRunner(at), lock: null };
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
function nodeGates(root, dir = '') {
  const at = dir ? join(root, dir) : root;
  const pkg = readJson(at, 'package.json');
  if (!pkg) return null;
  const { pm, lock } = dir ? subfolderNodeRunner(root, dir) : { pm: detectNodeRunner(root), lock: null };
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

function goGates(root) {
  if (!has(root, 'go.mod')) return null;
  return {
    stack: 'go',
    gates: [
      { name: 'go-build', run: 'go build ./...', paths: ['**/*.go', 'go.mod', 'go.sum'] },
      { name: 'go-vet', run: 'go vet ./...', paths: ['**/*.go'] },
      { name: 'go-test', run: 'go test ./...', paths: ['**/*.go', 'go.mod', 'go.sum'] },
    ],
  };
}

function rustGates(root) {
  if (!has(root, 'Cargo.toml')) return null;
  return {
    stack: 'rust',
    gates: [
      { name: 'cargo-build', run: 'cargo build --all-targets', paths: ['**/*.rs', '**/Cargo.toml', 'Cargo.lock'] },
      { name: 'cargo-test', run: 'cargo test', paths: ['**/*.rs', '**/Cargo.toml', 'Cargo.lock'] },
    ],
  };
}

function pythonGates(root) {
  if (!has(root, 'pyproject.toml') && !has(root, 'requirements.txt') && !has(root, 'setup.py')) return null;
  let prefix = '';
  if (has(root, 'uv.lock')) prefix = 'uv run ';
  else if (has(root, 'poetry.lock')) prefix = 'poetry run ';
  return { stack: `python${prefix ? ` (${prefix.split(' ')[0]})` : ''}`, gates: [{ name: 'pytest', run: `${prefix}pytest`, paths: ['**/*.py', 'pyproject.toml', 'requirements*.txt'] }] };
}

function javaGates(root) {
  if (has(root, 'gradlew')) return { stack: 'java (gradle)', gates: [{ name: 'gradle-check', run: './gradlew check' }] };
  if (has(root, 'pom.xml')) return { stack: 'java (maven)', gates: [{ name: 'maven-verify', run: has(root, 'mvnw') ? './mvnw -B verify' : 'mvn -B verify' }] };
  return null;
}

function rubyGates(root) {
  if (!has(root, 'Gemfile')) return null;
  if (has(root, '.rspec') || has(root, 'spec')) return { stack: 'ruby', gates: [{ name: 'rspec', run: 'bundle exec rspec' }] };
  return { stack: 'ruby', gates: [{ name: 'rake-test', run: 'bundle exec rake test' }] };
}

/**
 * A detector that reads only its own folder, made to work in a subfolder too: there its
 * commands run from inside the folder, and its paths are taken relative to it (a gate with no
 * paths gets the whole folder).
 */
const inFolder = (detectIn) => (root, dir = '') => {
  const found = detectIn(dir ? join(root, dir) : root);
  if (!found || !dir) return found;
  return {
    stack: found.stack,
    gates: found.gates.map((g) => ({ name: g.name, run: `cd ${dir} && ${g.run}`, paths: g.paths ? g.paths.map((p) => `${dir}/${p}`) : [`${dir}/**`] })),
  };
};

const DETECTORS = [nodeGates, inFolder(goGates), inFolder(rustGates), inFolder(pythonGates), inFolder(javaGates), inFolder(rubyGates)];

/**
 * Subfolders init never looks in for a project of their own: dependencies and build output,
 * vendored, sample and fixture code, docs, and test-only packages (an e2e/ Playwright package
 * tests the app; it is not an app). Folders whose name starts with a dot or `_`, or holds
 * anything but letters, digits, `.`, `_` and `-`, are skipped too, so a folder name always goes
 * into a gate's command and paths as it is.
 */
export const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'target', 'third_party', 'testdata', 'fixtures', 'examples', 'docs',
  'e2e', 'test', 'tests', '__tests__', 'cypress', 'playwright',
]);

// At most this many subfolders get gates, in name order, so a monorepo with dozens of packages
// doesn't get a hundred gates. The rest are listed in `capped` for a person to add by hand.
export const MAX_SUBFOLDER_PROJECTS = 8;

const SAFE_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The immediate subfolders init looks in, in name order. Links are never followed. */
export function projectFolders(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && SAFE_DIR.test(e.name) && !SKIP_DIRS.has(e.name.toLowerCase()))
    .map((e) => e.name)
    .sort();
}

/**
 * A subfolder project that the root's own build already covers gets no gates of its own: a crate
 * in the root's Cargo workspace, or a module of the root's Gradle or Maven build.
 */
function coveredByRoot(root, stack) {
  if (stack === 'rust') return /^\s*\[workspace\]/m.test(read(root, 'Cargo.toml') || '');
  if (stack.startsWith('java')) return ['gradlew', 'pom.xml', 'settings.gradle', 'settings.gradle.kts'].some((f) => has(root, f));
  return false;
}

/**
 * Returns { stacks: [names], gates: [gate], capped: [folders] } with unique gate names. The
 * root's projects come first, exactly as before subfolders were looked at; then each subfolder's,
 * named "<stack> in <folder>/", with gate names that start with the folder's name.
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
  const capped = [];
  let folders = 0;
  for (const dir of projectFolders(root)) {
    const found = DETECTORS.map((d) => d(root, dir)).filter((f) => f && !coveredByRoot(root, f.stack));
    if (!found.length) continue;
    if (folders >= MAX_SUBFOLDER_PROJECTS) {
      capped.push(dir);
      continue;
    }
    folders++;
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
  return { stacks, gates, capped };
}
