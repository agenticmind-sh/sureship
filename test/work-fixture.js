// A project ready for its build: code, confirmed house rules, a confirmed concept and a spec
// that passes. Shared by the build tests.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { SPEC_SECTION_NAMES } from '../src/spec.js';
import { conceptFile } from '../src/commands/concept.js';
import { runWorkNew } from '../src/commands/work.js';
import { runSpecCheck } from '../src/commands/spec.js';
import { recordPass } from '../src/work.js';
import { config as testConfig, confirmedRules, REPO, SIGNERS, signConcept, KEY } from './helpers.js';

export const NOW = new Date('2026-12-15T12:00:00.000Z');
export const ENV = { SURESHIP_SIGNING_KEY: KEY.key.export({ format: 'pem', type: 'pkcs8' }), GITHUB_REPOSITORY: REPO, HOME: tmpdir() };
export const SLUG = 'cancel-order';

export const CONCEPT = `---
status: confirmed
---

# Cancel an order

## Problem

Buyers can't cancel an order themselves.

## What exists

src/orders/ has place and ship.

## Options

1. A cancel button.

## Decisions

1. A cancel button, until the order ships.

## Invariants

- I1: A shipped order is never cancelled. Gate: test/orders.test.js
- I2: A cancelled order is refunded once. Gate: test/refunds.test.js

## Questions ledger

- Who can cancel? Answer: the buyer.

## Traps

Refunding twice.

## Breakdown

1. The handler.

## Parked

- Partial cancels.
`;


export function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

export function commitAll(root, msg = 'c') {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', msg, '--allow-empty');
  return git(root, 'rev-parse', 'HEAD');
}

export const SECTIONS = (anchor) => ({
  'Anchor commit': anchor,
  Objective: 'Let a buyer cancel an order before it ships.',
  'Code checks': `- Exists: nothing cancels today; src/orders/state.js only moves forward.
- Safe to add: only the order list reads the status.
- Fits the architecture: one handler per action.
- Still undecided: None.`,
  'Non-negotiables': 'A shipped order never changes state again.',
  Tasks: `1. The cancel handler.
   Path: src/orders/state.js, new src/orders/cancel.js
   Gate: node --test test/orders.test.js (I1)
2. The refund.
   Path: test/
   Gate: test/refunds.test.js (I2)`,
  Verification: `| Id | What is checked | How |
|----|-----------------|-----|
| V1 | A shipped order can't be cancelled | test "refuses shipped" |
| V2 | One refund per cancel | test "refunds once" |`,
  'Review guidance': 'The state change.',
  'Out of scope': 'None.',
  Claims: '- Migration: 0042\n- Port: 8080\n- File: src/orders/cancel.js',
});

export function specText(anchor, over = {}) {
  const s = { ...SECTIONS(anchor), ...over };
  return `# Cancel an order: spec\n\n${SPEC_SECTION_NAMES.filter((n) => s[n] != null).map((n) => `## ${n}\n\n${s[n]}\n`).join('\n')}`;
}

/**
 * { root, anchor }: a project on main with a remote, the house rules and concept confirmed,
 * and (unless spec is false) a spec that passed and is committed.
 */
export async function buildReady({ path = 'full', spec = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-build-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Zach Owner');
  git(root, 'config', 'user.email', 'z@example.com');
  git(root, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`);
  mkdirSync(join(root, '.sureship'), { recursive: true });
  writeFileSync(join(root, '.sureship/rules.md'), confirmedRules());
  writeFileSync(join(root, '.sureship/.gitignore'), 'state/\n');
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: testConfig().reviewers.keys.map(({ name, publicKey }) => ({ name, publicKey })) } }, null, 2));
  mkdirSync(join(root, 'src/orders'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src/orders/state.js'), 'export const states = [];\n');
  writeFileSync(join(root, 'test/orders.test.js'), '// tests\n');
  runWorkNew(root, testConfig(), { slug: SLUG, path, title: 'Cancel an order', log: () => {} });
  if (path === 'full') {
    writeFileSync(join(root, conceptFile(SLUG)), CONCEPT);
    await signConcept(root, SLUG);
    recordPass(root, SLUG, 'idea', { now: NOW, ...SIGNERS });
  }
  const anchor = commitAll(root, 'init');
  if (path === 'full' && spec) {
    writeFileSync(join(root, `.sureship/work/${SLUG}/spec.md`), specText(anchor));
    const r = runSpecCheck(root, { slug: SLUG, env: ENV, now: NOW });
    if (!r.ok) throw new Error(`fixture spec doesn't pass: ${r.problems.join('; ')}`);
    commitAll(root, 'spec');
  }
  return { root, anchor };
}
