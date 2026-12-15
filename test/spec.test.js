// M9, spec: the spec file, `spec check` and its refusals against the code at the anchor
// commit, the program form with phases, and the spec stage it passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  assert.match(stepHolds(item(), 'spec', ctx).reason, /spec\.md changed after its check passed/);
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
    `Tasks: task 1: src/orders/state.js doesn't exist at ${later.slice(0, 7)}: fix the path, or mark it \`new\` if the task creates it`,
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
  assert.deepEqual(p(`<!-- notes -->\n${head}\n| V1 | a | b |`), []);
});

test('claims are typed and plain, or "None."', () => {
  const p = (body) => problemsOf(specText('abc1234', { Claims: body }));
  assert.deepEqual(p('None.'), []);
  assert.deepEqual(p('- Flag: cancel-orders\n- Port: 08080'), []);
  assert.deepEqual(checkSpecText(specText('abc1234', { Claims: '- Port: 08080' })).claims, [{ kind: 'port', value: '8080' }]);
  assert.deepEqual(p('- Port: 70000'), ['Claims: port "70000" is not a port number (1 to 65535)']);
  assert.deepEqual(p('- Port: 0'), ['Claims: port "0" is not a port number (1 to 65535)']);
  assert.match(p('- Table: orders')[0], /"Table: orders" is not a claim: start it with Migration, Port, Flag, File/);
  assert.deepEqual(p('- Flag: two words'), ['Claims: flag "two words" must be one word (letters, digits, . : / _ -)']);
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
  assert.deepEqual(p('new src/payments/refund.js'), [`Tasks: task 1: new src/payments/refund.js goes in src/payments/, which doesn't exist at ${at}: list the folder as new too, or fix the path`]);
  assert.deepEqual(p('new src/payments/, new src/payments/refund.js'), []);
  assert.deepEqual(p('new top.js'), []);
  assert.deepEqual(p('src/orders/link.js'), [`Tasks: task 1: src/orders/link.js is a link at ${at}; name the file it points to`]);
  assert.deepEqual(p('src/orders/file/'), [`Tasks: task 1: src/orders/file/ is a file at ${at}, not a folder`]);
  assert.deepEqual(p('src/orders'), []);
  assert.deepEqual(p('new src/orders/file/x.js'), [`Tasks: task 1: new src/orders/file/x.js goes in src/orders/file/, which doesn't exist at ${at}: list the folder as new too, or fix the path`]);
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
  const two = { Tasks: '- Button.\n  Path: new src/orders/button.js\n  Gate: t (I2)', Claims: '- Port: 3000' };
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
  assert.match(stepHolds(item(), 'spec', ctx).reason, /program\.md changed after its check passed/);
  // a phase that loses its invariant leaves it unmapped across the program
  writeSpec(root, specText(anchor, { ...two, Tasks: '- Button.\n  Path: new src/orders/button.js\n  Gate: t' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, ['Phases: invariant I2 from the concept is not in any phase\'s task gate: name it in the `Gate:` line of the task that proves it']);
  // a problem in a phase says which phase
  writeSpec(root, specText(anchor, { ...two, Tasks: '- Button.\n  Path: src/nowhere.js\n  Gate: t (I2)' }), 'phases/02-ui.md');
  assert.deepEqual(check(root).problems, [`phases/02-ui.md: Tasks: task 1: src/nowhere.js doesn't exist at ${anchor.slice(0, 7)}: fix the path, or mark it \`new\` if the task creates it`]);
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

test('the stage digest of a program covers each phase, and is null when one is missing', () => {
  const files = { 'w/program.md': PROGRAM('abc1234'), 'w/phases/01-api.md': 'a', 'w/phases/02-ui.md': 'b' };
  const read = (rel) => (rel in files ? Buffer.from(files[rel]) : null);
  const d = stageDigest(read, 'w/program.md');
  assert.match(d, /^sha256:/);
  files['w/phases/02-ui.md'] = 'c';
  assert.notEqual(stageDigest(read, 'w/program.md'), d);
  delete files['w/phases/02-ui.md'];
  assert.equal(stageDigest(read, 'w/program.md'), null);
  assert.equal(stageDigest(read, 'w/spec.md'), null);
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
