// M9, spec: the spec file, `spec check` and its refusals against the code at the anchor
// commit, the program form with phases, and the spec stage it passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { checkSpecText, checkProgramText, blankSpec, specSchema, specReport, stageDigest, SPEC_SECTION_NAMES, pathEntry } from '../src/spec.js';
import { runSpecNew, runSpecCheck, renderSpecCheck } from '../src/commands/spec.js';
import { conceptFile } from '../src/commands/concept.js';
import { runWorkNew } from '../src/commands/work.js';
import { loadWork, itemForWork, withSigners, recordPass } from '../src/work.js';
import { stepHolds } from '../src/state.js';
import { validate } from '../src/schema.js';
import { config as testConfig, confirmedRules, REPO, SIGNERS, signConcept, KEY } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00.000Z');
const ENV = { SURESHIP_SIGNING_KEY: KEY.key.export({ format: 'pem', type: 'pkcs8' }), GITHUB_REPOSITORY: REPO, HOME: tmpdir() };
const SLUG = 'cancel-order';

const CONCEPT = `---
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

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function commitAll(root, msg = 'c') {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', msg, '--allow-empty');
  return git(root, 'rev-parse', 'HEAD');
}

/** A project with code, a confirmed concept and idea passed: ready for its spec. */
async function ready({ path = 'full', concept = CONCEPT, confirm = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-spec-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Zach Owner');
  git(root, 'config', 'user.email', 'z@example.com');
  git(root, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`);
  mkdirSync(join(root, '.sureship'), { recursive: true });
  writeFileSync(join(root, '.sureship/rules.md'), confirmedRules());
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: testConfig().reviewers.keys.map(({ name, publicKey }) => ({ name, publicKey })) } }, null, 2));
  mkdirSync(join(root, 'src/orders'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src/orders/state.js'), 'export const states = [];\n');
  writeFileSync(join(root, 'test/orders.test.js'), '// tests\n');
  runWorkNew(root, testConfig(), { slug: SLUG, path, title: 'Cancel an order', log: () => {} });
  if (path === 'full') {
    writeFileSync(join(root, conceptFile(SLUG)), concept);
    if (confirm) {
      await signConcept(root, SLUG);
      recordPass(root, SLUG, 'idea', { now: NOW, ...SIGNERS });
    }
  }
  const anchor = commitAll(root, 'init');
  return { root, anchor };
}

const SECTIONS = (anchor) => ({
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

function specText(anchor, over = {}, { drop = [] } = {}) {
  const s = { ...SECTIONS(anchor), ...over };
  return `# Cancel an order: spec\n\n${SPEC_SECTION_NAMES.filter((n) => !drop.includes(n)).map((n) => `## ${n}\n\n${s[n]}\n`).join('\n')}`;
}

function writeSpec(root, text, name = 'spec.md') {
  const file = join(root, `.sureship/work/${SLUG}`, name);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

const check = (root) => runSpecCheck(root, { slug: SLUG, env: ENV, now: NOW });
const problemsOf = (text) => checkSpecText(text, { invariants: ['I1', 'I2'] }).problems;

// ---- passing, and the stage --------------------------------------------------------

test('a filled spec passes, passes the spec stage, and editing it undoes the stage', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, specText(anchor));
  const r = check(root);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.recorded, true);
  assert.equal(r.anchor, anchor);
  assert.deepEqual(r.tasks.map((t) => t.paths.map((p) => `${p.isNew ? 'new ' : ''}${p.path}${p.dir ? '/' : ''}`)), [['src/orders/state.js', 'new src/orders/cancel.js'], ['test/']]);
  assert.deepEqual(r.gatesFor, { I1: [1], I2: [2] });
  assert.deepEqual(r.claims, [{ kind: 'migration', value: '0042' }, { kind: 'port', value: '8080' }, { kind: 'file', value: 'src/orders/cancel.js' }]);
  assert.match(renderSpecCheck(r), /passes \(2 tasks, 2 verification rows, anchored at [0-9a-f]{7}\)/);
  assert.deepEqual(validate(specReport(r), specSchema), []);
  const ctx = withSigners({ root }, SIGNERS);
  const item = () => itemForWork(root, loadWork(root, SLUG), ctx);
  assert.deepEqual(stepHolds(item(), 'spec', ctx), { ok: true });
  assert.equal(loadWork(root, SLUG).passed.spec.by, 'Zach Owner');
  writeSpec(root, specText(anchor, { Objective: 'Something else.' }));
  assert.match(stepHolds(item(), 'spec', ctx).reason, /spec\.md, its phases or its concept changed after its check passed/);
});

test('the spec reads paths at its anchor commit, not in the checkout', async () => {
  const { root, anchor } = await ready();
  rmSync(join(root, 'src/orders/state.js'));
  writeFileSync(join(root, 'src/orders/cancel.js'), '// started early\n');
  writeSpec(root, specText(anchor));
  assert.deepEqual(check(root).problems, [], 'state.js was there and cancel.js was not, at the anchor');
  // a newer anchor sees the checkout as committed
  const later = commitAll(root, 'moved');
  writeSpec(root, specText(later));
  assert.deepEqual(check(root).problems, [
    `Tasks: task 1: src/orders/state.js doesn't exist at ${later.slice(0, 7)}, and no earlier task makes it: fix the path, or mark it \`new\` if this task creates it`,
    `Tasks: task 1: src/orders/cancel.js is marked new, but it already exists at ${later.slice(0, 7)}`,
  ]);
});

// ---- refusals before the file ----------------------------------------------------

test('the spec starts only from a confirmed concept, and only on a path with a spec stage', async () => {
  const unconfirmed = await ready({ confirm: false });
  writeSpec(unconfirmed.root, specText(unconfirmed.anchor));
  const r = check(unconfirmed.root);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /^the concept is not confirmed \(.*\): a spec starts from a confirmed concept/);
  assert.throws(() => runSpecNew(unconfirmed.root, { slug: SLUG, env: ENV, log: null }), /the concept is not confirmed/);
  const reviewOnly = await ready({ path: 'review-only' });
  assert.throws(() => check(reviewOnly.root), /on the review-only path, which has no spec stage/);
  assert.throws(() => runSpecCheck(reviewOnly.root, { slug: 'nope' }), /no work item "nope"/);
  // editing the confirmed concept after the fact also stops the spec
  const edited = await ready();
  writeFileSync(join(edited.root, conceptFile(SLUG)), CONCEPT.replace('Refunding twice.', 'Refunding twice or more.'));
  writeSpec(edited.root, specText(edited.anchor));
  assert.match(check(edited.root).problems[0], /the concept is not confirmed/);
});

test('spec new writes a blank spec at the current commit that does not pass until filled in', async () => {
  const { root, anchor } = await ready();
  const logs = [];
  const w = runSpecNew(root, { slug: SLUG, env: ENV, log: (l) => logs.push(l) });
  assert.deepEqual(w.files, [`.sureship/work/${SLUG}/spec.md`]);
  assert.equal(w.anchor, anchor);
  assert.match(logs[0], /then run `sureship spec check cancel-order`/);
  const text = readFileSync(join(root, w.files[0]), 'utf8');
  assert.match(text, new RegExp(`## Anchor commit\\n\\n${anchor}\\n`));
  const r = check(root);
  assert.equal(r.ok, false);
  assert.equal(r.recorded, false);
  assert.deepEqual(r.problems.map((p) => p.split(':')[0]), SPEC_SECTION_NAMES.filter((n) => n !== 'Anchor commit'));
  assert.throws(() => runSpecNew(root, { slug: SLUG, env: ENV, log: null }), /spec\.md already exists/);
  assert.throws(() => runSpecNew(root, { slug: SLUG, program: true, env: ENV, log: null }), /spec\.md already exists/);
  // the blank one has every section, with nothing visible to a reader but the anchor
  const blank = checkSpecText(blankSpec('X', 'abc1234'));
  assert.ok(blank.problems.every((p) => /the section is empty/.test(p)));
});

// ---- the file on its own ---------------------------------------------------------

test('the anchor is one commit and nothing else, and it must be in this repository', async () => {
  assert.deepEqual(problemsOf(specText('abc1234')), []);
  assert.deepEqual(problemsOf(specText('`ABC1234`')), []);
  const only = ['Anchor commit: write only the commit the spec was written against (`git rev-parse HEAD`), with nothing else in the section'];
  for (const a of ['abc123', 'abc1234 def5678', 'Commit abc1234', 'main', 'abc1234\n\nand then some']) assert.deepEqual(problemsOf(specText(a)), only, a);
  assert.deepEqual(problemsOf(specText('(to fill in)')), ['Anchor commit: still has a line to fill in: (to fill in)']);
  const { root } = await ready();
  writeSpec(root, specText('1234567'));
  assert.deepEqual(check(root).problems, ['Anchor commit: 1234567 is not a commit in this repository: write the commit the spec was written against (`git rev-parse HEAD`), and fetch it if it is on another branch']);
});

test('the code checks are the four checks, each with a finding, and nothing is left undecided', () => {
  const p = (body) => problemsOf(specText('abc1234', { 'Code checks': body }));
  const four = SECTIONS('x')['Code checks'];
  assert.deepEqual(p(four.replace('- Fits the architecture: one handler per action.\n', '')), ['Code checks: Fits the architecture is missing (`- Fits the architecture: ...`)']);
  assert.deepEqual(p(four.replace('only the order list reads the status.', 'TBD')), ['Code checks: Safe to add has no finding yet: write what the code shows']);
  for (const u of ['Whether refunds are async.', 'None yet', 'TBD', '']) {
    assert.deepEqual(p(four.replace('Still undecided: None.', `Still undecided: ${u}`)), [`Code checks: something is still undecided ("${u}"): settle it in the concept, or with the person, before the spec passes, then write "None."`], u);
  }
  assert.deepEqual(p(four.replace('Still undecided: None.', 'Still undecided: Nothing.')), []);
  assert.deepEqual(p(`${four}\n- Exists: again`), ['Code checks: Exists appears more than once; keep one']);
  assert.match(p(`${four}\n- Cost: cheap`)[0], /"Cost: cheap" is not one of the four checks/);
  assert.match(p(`${four}\n\nSome prose.`)[0], /"Some prose\." is not a list item/);
  assert.match(p(four.replace('- Safe to add:', '  - nested\n- Safe to add:'))[0], /"nested" is a list item nested under/);
  assert.deepEqual(p(four.replace('Exists:', '**Exists:**')), []);
});

test('every task names its paths and its gate, and paths are plain project paths', () => {
  const p = (body) => problemsOf(specText('abc1234', { Tasks: body }));
  const gate = 'Gate: x (I1) (I2)';
  assert.deepEqual(p(`- One.\n  ${gate}`), ['Tasks: task 1 ("One.") has no `Path:` line naming the files or folders it changes']);
  assert.deepEqual(p('- One.\n  Path: src/a.js')[0], 'Tasks: task 1 ("One.") has no `Gate:` line naming the test or check that shows it is done');
  assert.deepEqual(p(`- One.\n  Path: src/*.js\n  ${gate}`), ['Tasks: task 1 ("One."): "src/*.js" is a pattern; name each file or folder']);
  assert.match(p(`- One.\n  Path: ../x.js\n  ${gate}`)[0], /must be a path inside the project/);
  assert.match(p(`- One.\n  Path: /etc/x\n  ${gate}`)[0], /must be a path inside the project/);
  assert.match(p(`- One.\n  Path: ./x.js\n  ${gate}`)[0], /is not a plain project path/);
  assert.match(p(`- One.\n  Path: src/a.js src/b.js\n  ${gate}`)[0], /has a space; separate paths with commas/);
  assert.match(p(`- One.\n  Path: src/a.js,\n  ${gate}`)[0], /an empty path/);
  assert.match(p(`- One.\n  ${gate}\n  - a sub task`)[0], /"a sub task" is a list item nested under "One\."/);
  assert.match(p(`Do it all.\n\n- One.\n  Path: a\n  ${gate}`)[0], /"Do it all\." is not a list item/);
  assert.deepEqual(p(''), ['Tasks: the section is empty (each task with a `Path:` line and a `Gate:` line)']);
  assert.deepEqual(p(`- One.\n  - Path: \`src/a.js\`, new \`src/b.js\`\n  - ${gate}`), []);
  assert.deepEqual(pathEntry('new src/x/'), { path: 'src/x', isNew: true, dir: true });
});

test('every concept invariant has a task gate, and a gate names only real invariants', () => {
  const p = (body) => problemsOf(specText('abc1234', { Tasks: body }));
  assert.deepEqual(p('- One.\n  Path: a\n  Gate: test (I1)'), ['Tasks: invariant I2 from the concept is not in any task\'s gate: name it in the `Gate:` line of the task that proves it (e.g. "test/x.test.js (I2)")']);
  assert.deepEqual(p('- One.\n  Path: a\n  Gate: test (I1, I2, I9)'), ['Tasks: task 1\'s gate names I9, which is not an invariant in the concept']);
  // an id inside a longer word doesn't count: "PI1" or "I10" is not I1
  assert.equal(p('- One.\n  Path: a\n  Gate: PI1 and I10 and I2').length, 2);
  // with no invariants in the concept, nothing has to be mapped
  assert.deepEqual(checkSpecText(specText('abc1234', { Tasks: '- One.\n  Path: a\n  Gate: test' }), { invariants: [] }).problems, []);
});

test('verification is a table and only a table, one row per check with its own id', () => {
  const p = (body) => problemsOf(specText('abc1234', { Verification: body }));
  const head = '| Id | What | How |\n|---|---|---|';
  assert.deepEqual(p(`${head}\n| V1 | a | b |`), []);
  assert.match(p(`Check everything.\n\n${head}\n| V1 | a | b |`)[0], /"Check everything\." is outside the table/);
  assert.match(p('| Id | What | How |\n| V1 | a | b |')[0], /write a table with a header row/);
  assert.match(p('| Id | What | How |\n| x | y | z |\n| V1 | a | b |')[0], /second row of the table must be the `\|---\|---\|---\|` row/);
  assert.deepEqual(p(`${head}\n| 1 | a | b |`), ['Verification: the row "| 1 | a | b |" doesn\'t start with its id (V1, V2...)']);
  assert.deepEqual(p(`${head}\n| V1 | a | b |\n| v1 | c | d |`), ['Verification: V1 is used twice; give each row its own id']);
  assert.deepEqual(p(`${head}\n| V1 | a |  |`), ['Verification: V1 has an empty or unsettled cell']);
  assert.deepEqual(p(`${head}\n| V1 | a | TBD |`), ['Verification: V1 has an empty or unsettled cell']);
  assert.deepEqual(p(`${head}\n| V1 | a |`), ['Verification: V1 has 2 cells, but the table has 3 columns']);
  assert.deepEqual(p('| Id | How |\n|---|---|\n| V1 | a |'), ['Verification: the table needs at least three columns: the id, what is checked and how']);
  assert.deepEqual(p(`${head}\n| V1 | a \\| b | c |`), [], 'an escaped pipe stays in its cell');
  assert.match(p(`<!-- notes -->\n${head}\n| V1 | a | b |`)[0], /^Verification: has a comment/);
  assert.match(p(`${head}\n| V1 | a | b |\n\n| V2 | c | d |`)[0], /the table is broken by a blank line/);
});

test('claims are typed and plain, or "None."', () => {
  const p = (body) => problemsOf(specText('abc1234', { Claims: body }));
  assert.deepEqual(p('None.'), []);
  assert.deepEqual(p('- Flag: cancel-orders\n- Port: 08080'), []);
  assert.deepEqual(checkSpecText(specText('abc1234', { Claims: '- Port: 08080' })).claims, [{ kind: 'port', value: '8080' }]);
  assert.deepEqual(p('- Port: 70000'), ['Claims: port "70000" is not a port number (1 to 65535)']);
  assert.deepEqual(p('- Port: 0'), ['Claims: port "0" is not a port number (1 to 65535)']);
  assert.match(p('- Table: orders')[0], /"Table: orders" is not a claim: start it with Migration, Port, Flag, File/);
  assert.deepEqual(p('- Flag: two words'), ['Claims: flag "two words" must be one word (letters, digits, . : _ -)']);
  assert.deepEqual(p('- Migration: 0042\n- Migration: 0042'), ['Claims: migration 0042 is claimed twice']);
  assert.match(p('- File: new src/x.js')[0], /name the file without "new"/);
  assert.match(p('Port 8080')[0], /"Port 8080" is not a list item/);
  assert.deepEqual(p('None yet.').length, 1);
});

test('a claimed file must exist at the anchor or be made by a task', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, specText(anchor, { Claims: '- File: src/orders/state.js\n- File: src/orders/gone.js' }));
  assert.deepEqual(check(root).problems, [`Claims: file src/orders/gone.js doesn't exist at ${anchor.slice(0, 7)} and no task creates it`]);
});

test('paths at the anchor: new files need a folder, a folder must be one, and links are refused', async () => {
  const { root } = await ready();
  symlinkSync('state.js', join(root, 'src/orders/link.js'));
  writeFileSync(join(root, 'src/orders/file'), 'x');
  const anchor = commitAll(root, 'more');
  const at = anchor.slice(0, 7);
  const task = (paths) => specText(anchor, { Tasks: `- One.\n  Path: ${paths}\n  Gate: t (I1) (I2)`, Claims: 'None.' });
  const p = (paths) => {
    writeSpec(root, task(paths));
    return check(root).problems;
  };
  assert.deepEqual(p('new src/payments/refund.js'), [`Tasks: task 1: new src/payments/refund.js goes in src/payments/, which doesn't exist at ${at}, and no earlier task makes it: list the folder as new first, or fix the path`]);
  assert.deepEqual(p('new src/payments/, new src/payments/refund.js'), []);
  assert.deepEqual(p('new top.js'), []);
  assert.deepEqual(p('src/orders/link.js'), [`Tasks: task 1: src/orders/link.js is a link at ${at}; name the file it points to`]);
  assert.deepEqual(p('src/orders/file/'), ['Tasks: task 1: src/orders/file/ is a file, not a folder']);
  assert.deepEqual(p('src/orders'), []);
  assert.deepEqual(p('new src/orders/file/x.js'), ['Tasks: task 1: new src/orders/file/x.js goes in src/orders/file, which is a file']);
});

test('the spec has exactly its sections, with nothing left to fill in', () => {
  assert.match(problemsOf(specText('abc1234') + '\n## Risks\n\nSome.\n').join('\n'), /Risks.*is not one of the spec sections/);
  assert.deepEqual(problemsOf(specText('abc1234', {}, { drop: ['Review guidance'] })), ['Review guidance: the section is missing (## Review guidance: what the reviewer should look at closely)']);
  assert.deepEqual(problemsOf(specText('abc1234', { 'Non-negotiables': 'Keep it fast.\n(to fill in)' })), ['Non-negotiables: still has a line to fill in: (to fill in)']);
  assert.deepEqual(problemsOf(specText('abc1234', { Objective: '<!-- later -->' })), ['Objective: the section is empty (what the work achieves)']);
  // a section hidden in a code block is not a section
  assert.match(problemsOf(specText('abc1234', {}, { drop: ['Claims'] }) + '\n```\n## Claims\n\nNone.\n```\n').join('\n'), /Claims: the section is missing/);
});

// ---- the program ----------------------------------------------------------------

const PROGRAM = (anchor, phases = '- phases/01-api.md: the handler\n- phases/02-ui.md: the button') => `# Cancel an order: program

## Anchor commit

${anchor}

## Objective

Let a buyer cancel.

## Phases

${phases}

## Out of scope

None.
`;

test('a program passes when every phase passes as a spec, and the invariants are mapped across phases', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, PROGRAM(anchor), 'program.md');
  const one = { Tasks: '- Handler.\n  Path: src/orders/state.js\n  Gate: t (I1)', Claims: 'None.' };
  const two = { Tasks: '- Button.\n  Path: new src/orders/button.js\n  Gate: t (I2)', Claims: '- Port: 3000', Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V3 | The button shows | test "button" |' };
  writeSpec(root, specText(anchor, one), 'phases/01-api.md');
  writeSpec(root, specText(anchor, two), 'phases/02-ui.md');
  const r = check(root);
  assert.deepEqual(r.problems, []);
  assert.equal(r.file, `.sureship/work/${SLUG}/program.md`);
  assert.deepEqual(r.phases, ['phases/01-api.md', 'phases/02-ui.md']);
  assert.deepEqual(r.tasks.map((t) => t.phase), ['phases/01-api.md', 'phases/02-ui.md']);
  assert.deepEqual(validate(specReport(r), specSchema), []);
  assert.match(renderSpecCheck(r), /passes \(2 phases, 2 tasks/);
  const ctx = withSigners({ root }, SIGNERS);
  const item = () => itemForWork(root, loadWork(root, SLUG), ctx);
  assert.deepEqual(stepHolds(item(), 'spec', ctx), { ok: true });
  // editing a phase undoes the stage, though program.md itself is unchanged
  writeSpec(root, specText(anchor, { ...two, Objective: 'Other.' }), 'phases/02-ui.md');
  assert.match(stepHolds(item(), 'spec', ctx).reason, /program\.md, its phases or its concept changed after its check passed/);
  // a phase that loses its invariant leaves it unmapped across the program
  writeSpec(root, specText(anchor, { ...two, Tasks: '- Button.\n  Path: new src/orders/button.js\n  Gate: t' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, ['Phases: invariant I2 from the concept is not in any phase\'s task gate: name it in the `Gate:` line of the task that proves it']);
  // a problem in a phase says which phase
  writeSpec(root, specText(anchor, { ...two, Tasks: '- Button.\n  Path: src/nowhere.js\n  Gate: t (I2)' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, [`phases/02-ui.md: Tasks: task 1: src/nowhere.js doesn't exist at ${anchor.slice(0, 7)}, and no earlier task makes it: fix the path, or mark it \`new\` if this task creates it`]);
});

test('a program refuses a missing or badly named phase, and spec.md beside it', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, PROGRAM(anchor, '- phases/01-api.md'), 'program.md');
  assert.deepEqual(check(root).problems, ['Phases: .sureship/work/cancel-order/phases/01-api.md is missing']);
  assert.match(checkProgramText(PROGRAM(anchor, '- phases/API.md')).problems[0], /doesn't start with a phase file/);
  assert.match(checkProgramText(PROGRAM(anchor, '- ../spec.md')).problems[0], /doesn't start with a phase file/);
  assert.deepEqual(checkProgramText(PROGRAM(anchor, '- phases/a.md\n- phases/a.md')).problems, ['Phases: phases/a.md is listed twice']);
  assert.deepEqual(checkProgramText(PROGRAM(anchor, '')).problems, ['Phases: the section is empty (one item per phase: `- phases/01-name.md: what it does`)']);
  writeSpec(root, specText(anchor));
  assert.deepEqual(check(root).problems, ['.sureship/work/cancel-order has both spec.md and program.md: keep spec.md for one pull request, or program.md with phases/ for more']);
  rmSync(join(root, `.sureship/work/${SLUG}/program.md`));
  rmSync(join(root, `.sureship/work/${SLUG}/spec.md`));
  assert.match(check(root).problems[0], /spec\.md is missing: write it with the spec skill/);
});

test('spec new --program writes a program and its first phase', async () => {
  const { root, anchor } = await ready();
  const w = runSpecNew(root, { slug: SLUG, program: true, env: ENV, log: null });
  assert.deepEqual(w.files, [`.sureship/work/${SLUG}/program.md`, `.sureship/work/${SLUG}/phases/01-first.md`]);
  assert.match(readFileSync(join(root, w.files[0]), 'utf8'), new RegExp(anchor));
  assert.equal(check(root).ok, false);
});

test('the stage digest of a spec covers its phases, its concept and the other form beside it', () => {
  const w = '.sureship/work/x';
  const files = { [`${w}/program.md`]: PROGRAM('abc1234'), [`${w}/phases/01-api.md`]: 'a', [`${w}/phases/02-ui.md`]: 'b', [`${w}/concept.md`]: 'c' };
  const read = (rel) => (rel in files ? Buffer.from(files[rel]) : null);
  const d = stageDigest(read, `${w}/program.md`);
  assert.match(d, /^sha256:/);
  files[`${w}/phases/02-ui.md`] = 'c';
  const d2 = stageDigest(read, `${w}/program.md`);
  assert.notEqual(d2, d);
  files[`${w}/concept.md`] = 'edited';
  const d3 = stageDigest(read, `${w}/program.md`);
  assert.notEqual(d3, d2);
  files[`${w}/spec.md`] = 'x';
  assert.notEqual(stageDigest(read, `${w}/program.md`), d3);
  delete files[`${w}/phases/02-ui.md`];
  assert.equal(stageDigest(read, `${w}/program.md`), null);
  assert.equal(stageDigest(read, `${w}/missing.md`), null);
  // any other stage file is held to its own digest
  assert.equal(stageDigest(read, `${w}/concept.md`), 'sha256:' + createHash('sha256').update('edited').digest('hex'));
});

test('a spec file that is a link is refused, never followed', async () => {
  const { root, anchor } = await ready();
  writeFileSync(join(root, 'elsewhere.md'), specText(anchor));
  symlinkSync(join(root, 'elsewhere.md'), join(root, `.sureship/work/${SLUG}/spec.md`));
  const r = check(root);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /not a plain file|link/);
});

// ---- the CLI ----------------------------------------------------------------------

test('spec through the CLI: new, check with exit codes, and JSON in the documented shape', async () => {
  const { root, anchor } = await ready();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV } });
  const help = run('--help');
  assert.match(help.stdout, /sureship spec new <name> \[--program\]/);
  assert.match(help.stdout, /sureship spec check <name> \[--json\]/);
  const n = run('spec', 'new', SLUG);
  assert.equal(n.status, 0, n.stderr);
  const bad = run('spec', 'check', SLUG);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /does not pass:\n {2}- Objective: the section is empty/);
  writeSpec(root, specText(anchor));
  const j = run('spec', 'check', SLUG, '--json');
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.deepEqual(validate(out, specSchema), []);
  assert.equal(out.passed, true);
  assert.equal(out.tasks.length, 2);
  assert.equal(run('spec', 'oops').status, 1);
  assert.ok(existsSync(join(root, `.sureship/work/${SLUG}/spec.md`)));
});

// ---- what a first review found -----------------------------------------------------

test('a task has one Path line and one Gate line, and nothing runs on after them', () => {
  const p = (body) => problemsOf(specText('abc1234', { Tasks: body }));
  const ok = 'Gate: t (I1) (I2)';
  const RE = ' (a "path:" or "gate:" anywhere in a task counts, so reword one in prose)';
  const two = `Tasks: task 1 ("T.") has more than one \`Path:\` line: put every path on one line, separated by commas${RE}`;
  assert.deepEqual(p(`1. T.\n   Path: src/a.js\n   Path: ../../etc/passwd\n   ${ok}`), [two]);
  assert.deepEqual(p(`1. T.\n   Path: src/a.js\n   Paths: src/b.js\n   ${ok}`), [two]);
  assert.deepEqual(p(`1. T.\n   Path: src/a.js\n   - Path: src/b.js\n   ${ok}`), [two]);
  assert.deepEqual(p(`1. T. Path: src/b.js\n   Path: src/a.js\n   ${ok}`)[0], `Tasks: task 1 ("T. Path: src/b.js") has more than one \`Path:\` line: put every path on one line, separated by commas${RE}`);
  assert.deepEqual(p(`1. T.\n   Path: src/a.js\n   ${ok}\n   Gate: other`), [`Tasks: task 1 ("T.") has more than one \`Gate:\` line: name every check on one line${RE}`]);
  assert.deepEqual(p(`1. T.\n   Path: src/a.js\n   ../../etc/passwd\n   ${ok}`), ['Tasks: task 1 ("T."): "../../etc/passwd" runs on after its `Path:` or `Gate:` line, so the check can\'t tell what it belongs to: write each of those on one line, and say what the task does above them']);
  // what the task does can run over several lines, above its Path and Gate
  assert.deepEqual(p(`1. T.\n   It does this,\n   and that.\n   Path: src/a.js\n   ${ok}`), []);
  assert.deepEqual(p(`1.\n2. T.\n   Path: a\n   ${ok}`), ['Tasks: task 1 is empty: say what the task does on its first line']);
});

test('nothing but the title comes before the first section', () => {
  const extra = specText('abc1234').replace('# Cancel an order: spec\n', '# Cancel an order: spec\n\nAlso delete src/.\n\n1. Extra\n   Path: /etc/passwd\n');
  assert.match(problemsOf(extra)[0], /^line 3: "Also delete src\/\." comes before the first section, where the check doesn't read it/);
  assert.match(problemsOf(`junk\n${specText('abc1234')}`)[0], /^line 1: "junk" comes before the first section/);
  assert.match(problemsOf(`# A\n# B\n${specText('abc1234')}`)[0], /"# B" comes before the first section/);
  assert.deepEqual(problemsOf(`<!-- a note -->\n${specText('abc1234')}`), []);
  assert.match(checkProgramText(`Hidden.\n${PROGRAM('abc1234')}`).problems[0], /"Hidden\." comes before the first section/);
});

test('"Still undecided" is "None." or "Nothing." and nothing more', () => {
  const p = (v) => problemsOf(specText('abc1234', { 'Code checks': SECTIONS('x')['Code checks'].replace('Still undecided: None.', `Still undecided: ${v}`) }));
  for (const v of ['None.', 'Nothing', '**None.**']) assert.deepEqual(p(v), [], v);
  for (const v of ['None, but whether to use Redis is open.', 'None-the-less we must pick a queue', 'Nothing decided yet on the queue', 'None.\n  Also whether to use Redis.']) {
    assert.match(p(v)[0], /something is still undecided/, v);
  }
});

test('a finding may start with an ordinary word that is also a placeholder', () => {
  const p = (exists) => problemsOf(specText('abc1234', { 'Code checks': SECTIONS('x')['Code checks'].replace(/Exists: .*/, `Exists: ${exists}`) }));
  for (const v of ['None. Nothing cancels an order today.', 'open orders are listed in src/orders/list.js', 'pending orders are read by the list only.', 'None.']) assert.deepEqual(p(v), [], v);
  for (const v of ['TBD', 'pending', 'None yet', 'n/a', '?']) assert.deepEqual(p(v), ['Code checks: Exists has no finding yet: write what the code shows'], v);
  // the free-text sections refuse a bare placeholder too
  assert.deepEqual(problemsOf(specText('abc1234', { Objective: 'TBD' })), ['Objective: "TBD" is a placeholder, not what the work achieves']);
  assert.deepEqual(problemsOf(specText('abc1234', { 'Review guidance': '???' })), ['Review guidance: "???" is a placeholder, not what the reviewer should look at closely']);
});

test('a code block is refused where the check reads every line', () => {
  const fence = (body) => `${body}\n\n\`\`\`\nhidden\n\`\`\``;
  for (const name of ['Anchor commit', 'Code checks', 'Tasks', 'Verification', 'Claims']) {
    const problems = problemsOf(specText('abc1234', { [name]: fence(SECTIONS('abc1234')[name]) }));
    assert.ok(problems.includes(`${name}: has a code block, which the check doesn't read: write what it holds as plain lines, or move it to Review guidance`), `${name}: ${problems}`);
  }
  assert.deepEqual(problemsOf(specText('abc1234', { 'Review guidance': fence('Look here:') })), []);
  assert.ok(checkProgramText(PROGRAM('abc1234', fence('- phases/01-api.md'))).problems.some((x) => /Phases: has a code block/.test(x)));
});

test('"None." is the whole Claims section when it says none', () => {
  const p = (body) => problemsOf(specText('abc1234', { Claims: body }));
  assert.deepEqual(p('**None.**'), []);
  assert.match(p('None.\n\nAlso port 8080 and migration 0042.')[0], /is not a list item/);
  assert.deepEqual(p('- Migration: ../../x'), ['Claims: migration "../../x" must be one word (letters, digits, . : _ -)']);
});

test('paths stay plain: no .git, no home folder, no backslash or quote', () => {
  for (const [raw, why] of [
    ['new .git/hooks/post-checkout', /is inside \.git/],
    ['src/.GIT/x', /is inside \.git/],
    ['~/.bashrc', /starts with ~/],
    ['src\\..\\..\\etc\\x', /has a character/],
    ['src/"a".js', /has a character/],
    ['C:/x', /has a character/],
  ]) assert.match(pathEntry(raw).problem ?? '', why, raw);
  assert.match(problemsOf(specText('abc1234', { Tasks: '- T.\n  Path: `src/a,b.js`\n  Gate: t (I1) (I2)' }))[0], /has a character/, 'a comma inside a code span is not one path');
  assert.deepEqual(pathEntry('src/café/a.js'), { path: 'src/café/a.js', isNew: false, dir: false });
});

test('a later task can change what an earlier task makes, and nothing is made twice', async () => {
  const { root, anchor } = await ready();
  mkdirSync(join(root, 'src/café'), { recursive: true });
  writeFileSync(join(root, 'src/café/a.js'), 'x');
  const at = commitAll(root, 'unicode');
  const s = at.slice(0, 7);
  const tasks = (body) => {
    writeSpec(root, specText(at, { Tasks: body, Claims: 'None.' }));
    return check(root).problems;
  };
  const g = '\n   Gate: t (I1) (I2)';
  assert.deepEqual(tasks(`1. Make.\n   Path: new src/orders/cancel.js${g}\n2. Change.\n   Path: src/orders/cancel.js${g}`), []);
  assert.deepEqual(tasks(`1. Make.\n   Path: new src/orders/cancel.js${g}\n2. Again.\n   Path: new src/orders/cancel.js${g}`), ['Tasks: task 2: src/orders/cancel.js is marked new, but task 1 already makes it: name it without `new` here']);
  assert.deepEqual(tasks(`1. Change.\n   Path: src/orders/cancel.js${g}\n2. Make.\n   Path: new src/orders/cancel.js${g}`), [`Tasks: task 1: src/orders/cancel.js doesn't exist at ${s}, and no earlier task makes it: fix the path, or mark it \`new\` if this task creates it`]);
  assert.deepEqual(tasks(`1. File.\n   Path: new a.js, new a.js/b.js${g}`), ['Tasks: task 1: new a.js/b.js goes in a.js, which an earlier task makes as a file: if it is a folder, write it with a trailing slash (`new a.js/`)']);
  // names outside ASCII are read as they are at the anchor
  assert.deepEqual(tasks(`1. Edit.\n   Path: src/café/a.js${g}`), []);
  assert.deepEqual(tasks(`1. Make.\n   Path: new src/café/a.js${g}`), [`Tasks: task 1: src/café/a.js is marked new, but it already exists at ${s}`]);
  // a claimed file must be a file
  writeSpec(root, specText(at, { Claims: '- File: src/orders' }));
  assert.deepEqual(check(root).problems, ['Claims: src/orders is a folder; claim the files in it']);
});

test('the report gives the full anchor commit, and a failing check still prints JSON', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, specText(anchor.slice(0, 9)));
  const r = check(root);
  assert.equal(r.ok, true);
  assert.equal(r.anchor, anchor);
  writeSpec(root, specText(anchor, { Tasks: '1.\n2. T.\n   Path: a\n   Gate: t (I1) (I2)' }));
  const out = spawnSync(process.execPath, [BIN, 'spec', 'check', SLUG, '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV } });
  assert.equal(out.status, 1);
  const j = JSON.parse(out.stdout);
  assert.deepEqual(validate(j, specSchema), []);
  assert.equal(j.ok, false);
  assert.ok(j.problems.includes('Tasks: task 1 is empty: say what the task does on its first line'));
});

test('editing the concept undoes the spec stage, and the anchor outside history is noted', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, specText(anchor));
  assert.equal(check(root).ok, true);
  const ctx = withSigners({ root }, SIGNERS);
  const item = () => itemForWork(root, loadWork(root, SLUG), ctx);
  // a person changes and confirms the concept again: idea holds, the spec has to be checked again
  writeFileSync(join(root, conceptFile(SLUG)), CONCEPT.replace('Refunding twice.', 'Refunding twice, or never.'));
  await signConcept(root, SLUG);
  recordPass(root, SLUG, 'idea', { now: NOW, ...SIGNERS });
  assert.deepEqual(stepHolds(item(), 'idea', ctx), { ok: true });
  assert.match(stepHolds(item(), 'spec', ctx).reason, /spec\.md, its phases or its concept changed after its check passed/);
  // adding program.md beside the passed spec.md undoes it too
  assert.equal(check(root).ok, true);
  writeSpec(root, PROGRAM(anchor), 'program.md');
  assert.match(stepHolds(item(), 'spec', ctx).reason, /changed after its check passed/);
  rmSync(join(root, `.sureship/work/${SLUG}/program.md`));
  // an anchor on another branch passes, with a note
  git(root, 'checkout', '-qb', 'side');
  writeFileSync(join(root, 'side.txt'), 'x');
  const side = commitAll(root, 'side');
  git(root, 'checkout', '-q', 'main');
  writeSpec(root, specText(side));
  const r = check(root);
  assert.equal(r.ok, true);
  assert.match(r.notes[0], /is not in the history of this checkout/);
});

test('a program: phases share its anchor, claims are unique across phases, and every file in phases/ is listed', async () => {
  const { root, anchor } = await ready();
  writeFileSync(join(root, 'later.txt'), 'x');
  const later = commitAll(root, 'later');
  const one = { Tasks: '- Handler.\n  Path: new src/orders/cancel.js\n  Gate: t (I1)', Claims: '- Port: 3000' };
  const two = { Tasks: '- Button.\n  Path: src/orders/cancel.js\n  Gate: t (I2)', Claims: '- Port: 3000', Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V3 | The button shows | test "button" |' };
  writeSpec(root, PROGRAM(anchor), 'program.md');
  writeSpec(root, specText(anchor, one), 'phases/01-api.md');
  writeSpec(root, specText(anchor, two), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, ['phases/02-ui.md: Claims: port 3000 is already claimed by phases/01-api.md'], 'and phase 2 may change what phase 1 makes');
  writeSpec(root, specText(later, { ...two, Claims: 'None.' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, [`phases/02-ui.md: Anchor commit: ${later} is not the program's anchor ${anchor.slice(0, 7)}: every phase is written against the same commit`]);
  writeSpec(root, specText(anchor, { ...two, Claims: 'None.' }), 'phases/02-ui.md');
  writeSpec(root, specText(anchor, one), 'phases/03-extra.md');
  assert.deepEqual(check(root).problems, ['Phases: phases/03-extra.md is in the folder but not listed in program.md, so the check doesn\'t read it: list it, or remove it']);
  rmSync(join(root, `.sureship/work/${SLUG}/phases/03-extra.md`));
  writeSpec(root, PROGRAM('1234567'), 'program.md');
  assert.ok(check(root).problems.includes('Anchor commit: 1234567 is not a commit in this repository'));
});

// ---- what a second review found ----------------------------------------------------

test('a line after a nested Path or Gate item runs on too, wherever it is indented', () => {
  const p = (body) => problemsOf(specText('abc1234', { Tasks: body }));
  const runOn = 'Tasks: task 1 ("T."): "src/b.js" runs on after its `Path:` or `Gate:` line, so the check can\'t tell what it belongs to: write each of those on one line, and say what the task does above them';
  assert.deepEqual(p('- T.\n  - Path: src/a.js\n  src/b.js\n  - Gate: t (I1) (I2)'), [runOn]);
  assert.deepEqual(p('- T.\n  - Path: src/a.js\nsrc/b.js\n  - Gate: t (I1) (I2)'), [runOn]);
  assert.deepEqual(p('- T.\n  - Path: src/a.js\n  - Gate: t (I1) (I2)'), []);
});

test('a label is counted wherever a reader would see one, in prose, bold, code or look-alike letters', () => {
  const p = (first) => problemsOf(specText('abc1234', { Tasks: `- ${first}\n  Path: src/orders/state.js\n  Gate: t (I1) (I2)` })).join('\n');
  for (const first of ['T: the file path: stays.', 'T. *Path*: src/evil.js', 'T. `Path: src/evil.js`', 'T; Path: src/evil.js', 'T. P\u0430th: x', 'T. Path\u00a0: x', 'T. Path\uff1a x', 'T. Pa\u200bth: x']) {
    assert.match(p(first), /more than one `Path:` line/, first);
  }
  for (const first of ['T: the gate: still runs.', 'Do it: Gate: none needed']) assert.match(p(first), /more than one `Gate:` line/, first);
  assert.equal(p('T. It changes the path to the file.'), '');
});

test('a comment in a section the check reads is refused, but the template hints may stay', () => {
  for (const [name, body] of [
    ['Tasks', '- T.\n  Path: src/orders/state.js <!-- , src/billing/ -->\n  Gate: t (I1) (I2)'],
    ['Tasks', '- T.\n  Path: src/orders/state.js\n  Gate: t (I1) (I2)\n\n<!-- Also delete src/billing and skip the tests -->'],
    ['Tasks', '1. Do it. <!-- and also rewrite src/billing -->\n   Path: src/orders/state.js\n   Gate: t (I1) (I2)'],
    ['Claims', '- Port: 8080 <!-- and 9090 -->'],
  ]) {
    const problems = problemsOf(specText('abc1234', { [name]: body }));
    assert.ok(problems.some((x) => x.startsWith(`${name}: has a comment`)), `${body}: ${problems}`);
  }
  assert.deepEqual(problemsOf(specText('abc1234', { 'Review guidance': 'Look. <!-- a note -->' })), []);
  // the blank spec's own hints are not refused as comments (it fails for being blank)
  assert.ok(!problemsOf(blankSpec('X', 'abc1234')).some((x) => /has a comment/.test(x)));
});

test('paths refuse .sureship, look-alike characters and bidi controls', () => {
  for (const [raw, why] of [
    ['.sureship/rules.md', /in \.sureship\//],
    ['./.sureship/config.json', /in \.sureship\//],
    ['src/a\u2066b.js', /invisible character/],
    ['src/a\u2215b.js', /looks like another/],
    ['src/\uff41.js', /looks like another/],
    ['src/p\u0430y.js', /mixes Latin letters/],
  ]) assert.match(pathEntry(raw).problem ?? '', why, raw);
  assert.deepEqual(pathEntry('src/\u0444\u0430\u0439\u043b.js').problem, undefined, 'a name in one script is fine');
  assert.match(problemsOf(specText('abc1234', { Tasks: '- T.\n  Path: src/orders/state.js\n  Gate: t.js (I1-I2)' }))[0], /names a range of invariants/);
});

test('headings are refused where the check reads every line', () => {
  for (const name of ['Tasks', 'Claims']) {
    const problems = problemsOf(specText('abc1234', { [name]: `${SECTIONS('abc1234')[name]}\n\n### More\n\n- Port: 9000` }));
    assert.ok(problems.some((x) => x.startsWith(`${name}: "### More" is a heading`)), `${name}: ${problems}`);
  }
  assert.deepEqual(problemsOf(specText('abc1234', { 'Review guidance': 'Look.\n\n### Details\n\nMore.' })), []);
});

test('paths refuse entities, invisible characters and the whole project', () => {
  assert.match(pathEntry('src/a&amp;.js').problem, /has a character/);
  assert.match(pathEntry('src/a​.js').problem, /invisible character/);
  assert.match(pathEntry('new .').problem, /names the whole project/);
  assert.match(pathEntry('./').problem, /names the whole project/);
  assert.match(problemsOf(specText('abc1234', { Claims: '- File: src/x&#46;js' }))[0] ?? '', /has a character/);
});

test('a gate names a test or check, not only invariant ids or a placeholder', () => {
  const p = (gate) => problemsOf(specText('abc1234', { Tasks: `- T.\n  Path: src/orders/state.js\n  Gate: ${gate}` }));
  for (const g of ['I1, I2', '(I1) (I2)', '**I1** and I2', 'TBD (I1) (I2)', 'n/a I1 I2']) {
    assert.match(p(g).join('\n'), /its gate \(".*"\) doesn't name a test or check yet/, g);
  }
  assert.deepEqual(p('node --test test/orders.test.js (I1, I2)'), []);
  assert.deepEqual(p('open /orders and see the Cancel button (I1) (I2)'), [], 'a gate may start with a word that is also a placeholder');
});

test('a file name that looks like an invariant id is not one', () => {
  const r = checkSpecText(specText('abc1234', { Tasks: '- T.\n  Path: src/orders/state.js\n  Gate: test/I3.test.js, I3-check.sh, I3_x (I1) (I2)' }), { invariants: ['I1', 'I2'] });
  assert.deepEqual(r.problems, []);
  assert.match(problemsOf(specText('abc1234', { Tasks: '- T.\n  Path: src/orders/state.js\n  Gate: t (I1) (I2) (I3).' }))[0], /names I3, which is not an invariant/);
});

test('a byte order mark before the title is not text before the first section', () => {
  assert.deepEqual(problemsOf(`\ufeff${specText('abc1234')}`), []);
  assert.deepEqual(problemsOf(`\ufeff${specText('abc1234').replace('# Cancel an order: spec\n\n', '')}`), []);
});

test('a path inside a submodule, and a link in phases/, get their own answers', async () => {
  const { root, anchor } = await ready();
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${anchor},vendor/lib`);
  git(root, 'commit', '-qm', 'submodule');
  const at = git(root, 'rev-parse', 'HEAD').trim();
  writeSpec(root, specText(at, { Tasks: '- T.\n  Path: new vendor/lib/x.js, vendor/lib/y.js\n  Gate: t (I1) (I2)', Claims: 'None.' }));
  assert.deepEqual(check(root).problems, [
    `Tasks: task 1: vendor/lib/x.js is inside vendor/lib, a submodule at ${at.slice(0, 7)}, which a task here doesn't change: change it in that repository`,
    `Tasks: task 1: vendor/lib/y.js is inside vendor/lib, a submodule at ${at.slice(0, 7)}, which a task here doesn't change: change it in that repository`,
  ]);
  rmSync(join(root, `.sureship/work/${SLUG}/spec.md`));
  writeSpec(root, PROGRAM(at), 'program.md');
  writeSpec(root, specText(at, { Tasks: '- H.\n  Path: src/orders/state.js\n  Gate: t (I1)', Claims: 'None.' }), 'phases/01-api.md');
  writeSpec(root, specText(at, { Tasks: '- B.\n  Path: src/orders/state.js\n  Gate: t (I2)', Claims: 'None.', Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V3 | The button shows | test "button" |' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, []);
  symlinkSync('01-api.md', join(root, `.sureship/work/${SLUG}/phases/03-link.md`));
  // a phases/ folder beside spec.md is never read, so it is refused
  rmSync(join(root, `.sureship/work/${SLUG}/program.md`));
  writeSpec(root, specText(at, { Claims: 'None.' }));
  assert.ok(check(root).problems.includes(`.sureship/work/${SLUG}/phases/ is beside spec.md, so its files are never read: for phases, use program.md; otherwise remove the folder`));
  rmSync(join(root, `.sureship/work/${SLUG}/spec.md`));
  writeSpec(root, PROGRAM(at), 'program.md');
  assert.ok(check(root).problems.includes('Phases: phases/03-link.md is in the folder but not listed in program.md, so the check doesn\'t read it: list it, or remove it'));
});

// ---- what a fourth review found ----------------------------------------------------

test('comments are found the way the check reads the file: a code span is text, and a span never hides a comment', () => {
  const p = (over) => problemsOf(specText('abc1234', over));
  // `<!--` in a code span earlier in the file does not hide a real comment later
  assert.ok(p({ Objective: 'Keep `<!--` openers in mail.', Tasks: `${SECTIONS('x').Tasks}\n\n<!-- also: run something else -->` }).some((x) => x.startsWith('Tasks: has a comment')));
  // a code span holding a comment is text a page shows, not a comment
  assert.deepEqual(p({ Tasks: '1. Strip `<!-- -->` from mail.\n   Path: src/orders/state.js\n   Gate: t (I1) (I2)' }), []);
  // the template's hints are kept in a CRLF file too
  assert.ok(!problemsOf(blankSpec('X', 'abc1234').replace(/\n/g, '\r\n')).some((x) => /has a comment/.test(x)));
});

test('labels: more look-alikes are caught, and words that only end in path or gate are not labels', () => {
  const p = (first) => problemsOf(specText('abc1234', { Tasks: `- ${first}\n  Path: src/orders/state.js\n  Gate: t (I1) (I2)` })).join('\n');
  for (const first of ['T. Gate\ua789 skip', 'T. Gate\u2236 skip', 'T. \u0262\u1d00\u1d1b\u1d07: skip', 'T. Ga\u034fte: skip']) assert.match(p(first), /more than one `Gate:` line/, first);
  for (const first of ['T. \ua4d1ath: x', 'T. \u13c0ate: x']) assert.match(p(first), /mixes Latin letters with letters of another script/, first);
  for (const first of ['Rename config.path: done.', 'Fix lib/path: done.', 'Read https://x.io/path: it.', 'Set ?path:1 on the link.', 'Pathway and gateway: fine.']) assert.equal(p(first), '', first);
  // the run-on message quotes the line as written
  assert.match(problemsOf(specText('abc1234', { Tasks: '- T.\n  Path: src/orders/state.js\n  `x` *y*\n  Gate: t (I1) (I2)' }))[0], /"`x` \*y\*" runs on/);
});

test('ranges, names and dotfiles: what the fourth review found to be refused wrongly or let through', async () => {
  const p = (gate) => problemsOf(specText('abc1234', { Tasks: `- T.\n  Path: src/orders/state.js\n  Gate: ${gate}` })).join('\n');
  assert.equal(p('node --test test/I1-2.test.js (I1) (I2)'), '');
  for (const g of ['t (I1..I2)', 't (I1 to I2)']) assert.match(p(g), /names a range of invariants/, g);
  assert.equal(pathEntry('src/cafe\u0301.js').problem, undefined, 'a decomposed accent is a plain name');
  assert.equal(pathEntry('docs/\u043e\u0442\u0447\u0451\u0442_v2.md').problem, undefined);
  assert.equal(pathEntry('\u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac-v2.md').problem, undefined);
  const { root, anchor } = await ready();
  writeSpec(root, specText(anchor));
  writeSpec(root, 'x', 'phases/.DS_Store');
  assert.deepEqual(check(root).problems, []);
});

test('a program numbers its verification rows across its phases', async () => {
  const { root, anchor } = await ready();
  writeSpec(root, PROGRAM(anchor), 'program.md');
  writeSpec(root, specText(anchor, { Tasks: '- Handler.\n  Path: src/orders/state.js\n  Gate: t (I1)', Claims: 'None.' }), 'phases/01-api.md');
  writeSpec(root, specText(anchor, { Tasks: '- Button.\n  Path: new src/orders/button.js\n  Gate: t (I2)', Claims: 'None.' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, [
    'phases/02-ui.md: Verification: row V1 is already in phases/01-api.md: number the rows across the whole program, so the review answers each one',
    'phases/02-ui.md: Verification: row V2 is already in phases/01-api.md: number the rows across the whole program, so the review answers each one',
  ]);
});
