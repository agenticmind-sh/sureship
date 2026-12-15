// Detect a project's stack and its build, test and lint commands, so `init` asks nothing.
// Each detector looks at files in the repo root and suggests gates. The result is only a
// starting point: the project's settings file holds the final commands.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const has = (root, f) => existsSync(join(root, f));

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

function nodeGates(root) {
  const pkg = readJson(root, 'package.json');
  if (!pkg) return null;
  const pm = detectNodeRunner(root);
  const scripts = pkg.scripts || {};
  const run = (s) => (pm === 'npm' ? (s === 'test' ? 'npm test' : `npm run ${s}`) : `${pm} ${s === 'test' ? 'test' : `run ${s}`}`);
  const gates = [];
  for (const [name, candidates] of NODE_SCRIPTS) {
    const script = candidates.find((c) => scripts[c]);
    if (!script) continue;
    if (script === 'test' && /no test specified/.test(scripts.test)) continue;
    gates.push({ name, run: run(script) });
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

const DETECTORS = [nodeGates, goGates, rustGates, pythonGates, javaGates, rubyGates];

/** Returns { stacks: [names], gates: [gate] } with unique gate names. */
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
  return { stacks, gates };
}
