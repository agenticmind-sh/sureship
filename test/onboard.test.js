// M7, onboarding: the house rules, the interview for a new project, drafting from code, and
// the person who confirms them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRules, checkRules, confirmRulesText, renderRulesFile, addHouseSections, SECTION_NAMES, TO_FILL, NO_BRAND } from '../src/rules.js';
import { runInterview, questionsFor, houseRulesFromAnswers, slugFrom, answersSchema, LITE_LIMIT, QUESTIONS } from '../src/interview.js';
import { draftFromCode, caseOf } from '../src/draft.js';
import { runInit, REVIEW_RULES } from '../src/commands/init.js';
import { runRulesCheck, runRulesConfirm, personAtTerminal } from '../src/commands/rules.js';
import { addRule } from '../src/commands/lessons.js';
import { assertCanStart, newItem } from '../src/state.js';
import { loadWork } from '../src/work.js';
import { validate } from '../src/schema.js';
import { confirmedRules } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/onboard/', import.meta.url));
const NOW = new Date(2026, 11, 15, 12, 0, 0);

const FILLED = {
  Stack: '- TypeScript on Node.js 22\n- Database: PostgreSQL',
  Naming: 'Files in kebab-case.',
  Folders: 'src/ for code.',
  Migrations: 'Numbered SQL files in migrations/.',
  Brand: '- Colours: teal #0f766e',
  'Off-limits': '- Secrets and .env files',
};

function repo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-onboard-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Zach Owner'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'z@example.com'], { cwd: root });
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), c);
  }
  return root;
}

const fakeAsk = (answers) => {
  const asked = [];
  return { asked, ask: async (prompt) => { asked.push(prompt); return answers.shift(); } };
};

// ---- the rule file --------------------------------------------------------------

test('house rules pass only with all six sections filled and a matching confirmation', () => {
  const text = renderRulesFile(FILLED, REVIEW_RULES);
  const c = checkRules(text);
  assert.equal(c.filled, true);
  assert.equal(c.confirmed, false);
  assert.match(c.problems[0], /not confirmed: a person reads the house rules/);
  const ok = confirmRulesText(text, { by: 'Ana', date: '2026-12-15' });
  assert.match(ok, /^Confirmed by Ana on 2026-12-15 \(sha256:[0-9a-f]{64}\)\.$/m);
  assert.doesNotMatch(ok, /Not confirmed yet/);
  const good = checkRules(ok);
  assert.equal(good.ok, true);
  assert.deepEqual(good.parsed.confirmation.by, 'Ana');
  // confirming again replaces the line rather than adding a second one
  const again = confirmRulesText(ok, { by: 'Ben', date: '2026-12-16' });
  assert.equal(again.match(/^Confirmed by /gm).length, 1);
  assert.equal(checkRules(again).parsed.confirmation.by, 'Ben');
});

test('a missing, empty, comment-only or to-fill section is refused, and so is a duplicate', () => {
  for (const name of SECTION_NAMES) {
    const missing = { ...FILLED };
    delete missing[name];
    const text = renderRulesFile(FILLED, REVIEW_RULES).replace(new RegExp(`## ${name}\\n\\n[^#]*`), '');
    const c = checkRules(text);
    assert.equal(c.filled, false, name);
    assert.ok(c.problems.some((p) => p.startsWith(`${name}: the section is missing`)), name);
    assert.throws(() => confirmRulesText(text, { by: 'Ana', date: '2026-12-15' }), new RegExp(`not ready to confirm:[\\s\\S]*${name}: the section is missing`));
  }
  const empty = checkRules(renderRulesFile({ ...FILLED, Naming: '<!-- say how things are named -->' }, REVIEW_RULES));
  assert.match(empty.problems.join('\n'), /Naming: the section is empty/);
  const todo = checkRules(renderRulesFile({ ...FILLED, Brand: undefined }, REVIEW_RULES));
  assert.match(todo.problems.join('\n'), /Brand: still has a line to fill in: \(to fill in\)/);
  const twice = checkRules(`${renderRulesFile(FILLED, REVIEW_RULES)}\n## Stack\n\nGo\n`);
  assert.match(twice.problems.join('\n'), /Stack: the section appears more than once/);
  assert.match(checkRules(null).problems[0], /rules\.md is missing: run `sureship init --new`/);
});

test('editing a house-rule section unconfirms the rules; review rules and lessons do not', () => {
  const ok = confirmRulesText(renderRulesFile(FILLED, REVIEW_RULES), { by: 'Ana', date: '2026-12-15' });
  const edited = ok.replace('PostgreSQL', 'MySQL');
  assert.match(checkRules(edited).problems.join('\n'), /changed after Ana confirmed them on 2026-12-15/);
  // trailing spaces and blank lines around a section don't count as an edit
  assert.equal(checkRules(ok.replace('- Secrets and .env files', '- Secrets and .env files   \n\n')).ok, true);
  // a review rule, a rule accepted from lessons, or a new section elsewhere keeps the confirmation
  const withRule = ok.replace('## Paths that need', '- Prices are integers in cents. See src/money.ts.\n\n## Paths that need');
  assert.equal(checkRules(withRule).ok, true);
  const lesson = addRule(ok, '- Show dates in the viewer\'s time zone. (topic dates, seen on #3, #9)');
  assert.match(lesson, /## Rules from lessons/);
  assert.equal(checkRules(lesson).ok, true);
  // two confirmation lines are refused
  const doubled = ok.replace(/^(Confirmed by .*)$/m, '$1\n$1');
  assert.match(checkRules(doubled).problems.join('\n'), /more than one confirmation line/);
  // a heading inside a code block is not a section
  const fenced = ok.replace('- Secrets and .env files', '- Secrets\n\n```\n## Stack\n```');
  assert.equal(parseRules(fenced).duplicates.length, 0);
});

test('a confirmation needs a plain name and a date', () => {
  const text = renderRulesFile(FILLED, REVIEW_RULES);
  assert.throws(() => confirmRulesText(text, { by: ' ', date: '2026-12-15' }), /say who confirms/);
  assert.throws(() => confirmRulesText(text, { by: 'Ana (bot)', date: '2026-12-15' }), /brackets/);
  assert.throws(() => confirmRulesText(text, { by: 'Ana', date: 'today' }), /not a date/);
});

test('missing house-rule sections are added to an existing rule file, keeping every line', () => {
  const old = '# Review rules for this project\n\n## Rules\n\n- Prices are integers in cents.\n';
  const { text, added } = addHouseSections(old, FILLED);
  assert.deepEqual(added, SECTION_NAMES);
  assert.match(text, /^# Review rules for this project\n\nNot confirmed yet/);
  assert.ok(text.includes('## Rules\n\n- Prices are integers in cents.\n'));
  assert.ok(text.indexOf('## Off-limits') < text.indexOf('## Rules'));
  assert.equal(checkRules(text).filled, true);
  assert.deepEqual(addHouseSections(text, {}).added, []);
  // only the missing ones are added, and what a person wrote is left alone
  const partial = addHouseSections(text.replace(/## Brand\n\n[^#]*/, ''), {});
  assert.deepEqual(partial.added, ['Brand']);
  assert.match(partial.text, /## Brand\n\n\(to fill in\)/);
  assert.match(partial.text, /## Stack\n\n- TypeScript on Node\.js 22/);
});

// ---- the interview --------------------------------------------------------------

test('the Lite interview asks ten questions at most; Standard and Program ask more', async () => {
  for (const [size, max] of [['side', LITE_LIMIT], ['team', 12], ['large', 13]]) {
    const prompts = [];
    const { answers, asked, track } = await runInterview({
      ask: async (q, rec) => {
        prompts.push(q.key);
        assert.ok(q.required || rec, `${q.key} has a recommended answer`);
        if (q.key === 'building') return 'A booking page for a dental clinic';
        if (q.key === 'users') return 'Patients';
        if (q.key === 'size') return size;
        return ''; // Enter takes the recommendation
      },
    });
    assert.ok(asked.length <= max, `${size}: asked ${asked.length}`);
    assert.deepEqual(prompts, asked);
    assert.equal(track, { side: 'Lite', team: 'Standard', large: 'Program' }[size]);
    assert.equal(answers.stack, 'TypeScript on Node.js 22, with Next.js');
    if (size === 'side') {
      assert.equal(asked.length, 9);
      assert.ok(!asked.includes('naming'));
    } else assert.ok(asked.includes('naming') && asked.includes('migrations'));
    assert.equal(asked.includes('requirements'), size === 'large');
  }
  assert.deepEqual(questionsFor('side').map((q) => q.key), ['building', 'users', 'team', 'size', 'stack', 'database', 'deploy', 'brand', 'offLimits']);
});

test('a choice takes its key, its label or a clear start, and a wrong answer is asked again', async () => {
  const replies = ['Booking page', 'Patients', 'with a team', 'nope', 'large', '', '', '', '', '', '', '', '', ''];
  const { answers } = await runInterview({ ask: async () => replies.shift() });
  assert.equal(answers.team, 'team');
  assert.equal(answers.size, 'large');
  // the recommended size follows the team answer
  const rec = QUESTIONS.find((q) => q.key === 'size').recommend;
  assert.equal(rec({ team: 'team' }), 'team');
  assert.equal(rec({ team: 'solo' }), 'side');
});

test('an answers file is checked against its schema; missing answers take the recommendation', async () => {
  const { answers } = await runInterview({ given: { building: 'Fasting tracker', users: 'People fasting in Ramadan', stack: 'Python with Django', database: 'none' } });
  assert.equal(answers.size, 'side');
  const rules = houseRulesFromAnswers(answers);
  assert.match(rules.Naming, /snake_case/);
  assert.match(rules.Migrations, /^None: the project has no database/);
  assert.equal(rules.Brand, NO_BRAND);
  assert.match(rules.Stack, /Track: Lite \(side project\)/);
  await assert.rejects(runInterview({ given: { building: 'x' } }), /users: is required/);
  await assert.rejects(runInterview({ given: { building: 'x', users: 'y', size: 'huge' } }), /size: must be one of/);
  await assert.rejects(runInterview({ given: { building: 'x', users: 'y', colour: 'red' } }), /colour: is not a known field/);
  assert.deepEqual(validate({ building: 'x', users: 'y', slug: 'Bad Slug' }, answersSchema).length, 1);
  assert.equal(slugFrom('A booking page for a small dental clinic.'), 'booking-page-dental-clinic');
  assert.equal(slugFrom('?!'), 'first-idea');
});

test('init --new writes the house rules from the answers and the first concept', async () => {
  const root = repo();
  const { answers } = await runInterview({ given: { building: 'A booking page for a small dental clinic.', users: 'Patients and the front desk', brand: 'Teal #0f766e; logo in public/logo.svg; Inter', offLimits: 'Secrets; production data; billing' } });
  const dry = runInit(root, { answers, dryRun: true, log: () => {}, now: NOW });
  assert.ok(dry.written.includes('.sureship/work/booking-page-dental-clinic/concept.md'));
  assert.equal(existsSync(join(root, '.sureship')), false, 'dry run writes nothing');
  const lines = [];
  const r = runInit(root, { answers, log: (l) => lines.push(l), now: NOW });
  assert.deepEqual(r.written, ['.sureship/config.json', '.sureship/rules.md', '.sureship/.gitignore', '.github/workflows/sureship.yml', '.sureship/work/booking-page-dental-clinic/concept.md', '.sureship/work/booking-page-dental-clinic/work.json']);
  const rules = readFileSync(join(root, '.sureship/rules.md'), 'utf8');
  assert.match(rules, /## Off-limits\n\n- Secrets\n- production data\n- billing/);
  assert.match(rules, /## Brand\n\nTeal #0f766e/);
  assert.equal(r.rules.filled, true);
  assert.equal(r.rules.confirmed, false);
  assert.match(lines.join('\n'), /confirm them yourself in a terminal: `sureship rules confirm`/);
  const concept = readFileSync(join(root, '.sureship/work/booking-page-dental-clinic/concept.md'), 'utf8');
  assert.match(concept, /^---\nstatus: exploring\n---\n\n# A booking page for a small dental clinic\n/);
  for (const s of ['Problem', 'What exists', 'Options', 'Decisions', 'Invariants', 'Questions ledger', 'Traps', 'Breakdown', 'Parked']) assert.match(concept, new RegExp(`^## ${s}$`, 'm'));
  const work = loadWork(root, 'booking-page-dental-clinic');
  assert.equal(work.path, 'full');
  assert.equal(work.owner, 'Zach Owner');
  // idea waits for the person
  const item = newItem(work.slug, 'full', null);
  assert.throws(() => assertCanStart(item, 'idea', { root }), /cannot start idea: the house rules in \.sureship\/rules\.md are not ready: not confirmed/);
  await runRulesConfirm(root, { interactive: true, ask: fakeAsk(['', 'yes']).ask, now: NOW, log: () => {} });
  assert.doesNotThrow(() => assertCanStart(item, 'idea', { root }));
  assert.equal(runRulesCheck(root).parsed.confirmation.by, 'Zach Owner');
  // running it again never replaces the work item, even with --force, and keeps the rules
  const conceptFile = join(root, '.sureship/work/booking-page-dental-clinic/concept.md');
  writeFileSync(conceptFile, `${concept}\nA line a person wrote.\n`);
  for (const force of [false, true]) {
    assert.throws(() => runInit(root, { answers, force, log: () => {}, now: NOW }), /work item "booking-page-dental-clinic" already exists, and init never replaces one/);
  }
  assert.match(readFileSync(conceptFile, 'utf8'), /A line a person wrote\./);
  const again = runInit(root, { log: () => {}, now: NOW });
  assert.deepEqual(again.written, []);
  assert.equal(runRulesCheck(root).ok, true);
});

// ---- drafting from code ---------------------------------------------------------

function fixture(name) {
  const root = repo();
  cpSync(join(FIXTURES, name), root, { recursive: true });
  return root;
}

test('--from-code drafts stack and naming for a TypeScript, a Python and a Go repo', () => {
  const ts = draftFromCode(fixture('node-ts'));
  assert.deepEqual(ts.info.languages, ['TypeScript']);
  assert.deepEqual(ts.info.stacks, ['node (pnpm)']);
  assert.deepEqual(ts.info.frameworks, ['Next.js', 'React', 'Tailwind CSS']);
  assert.match(ts.bodies.Stack, /- Tools: node \(pnpm\); Node 22 \(from \.nvmrc\)/);
  assert.match(ts.bodies.Stack, /- Database: Prisma, PostgreSQL \(pg\)/);
  assert.match(ts.bodies.Stack, /- CI: GitHub Actions \(ci\.yml\)/);
  assert.match(ts.bodies.Stack, /- Runs on: Docker \(Dockerfile\)/);
  assert.equal(ts.info.naming['.ts'], 'kebab-case');
  assert.equal(ts.info.naming['.tsx'], 'PascalCase');
  assert.equal(ts.info.naming['TypeScript:functions and variables'], 'camelCase');
  assert.equal(ts.info.naming['TypeScript:classes and types'], 'PascalCase');
  assert.match(ts.bodies.Naming, /\.ts files: kebab-case \(4 of 4 with more than one word, such as date-format\.ts\)/);
  assert.match(ts.bodies.Migrations, /Prisma Migrate/);
  assert.match(ts.bodies.Brand, /`--color-primary` #0f766e/);
  assert.match(ts.bodies.Brand, /Logo files: .*`public\/logo\.svg`/);
  assert.match(ts.bodies.Brand, /Fonts: Inter/);
  assert.match(ts.bodies.Folders, /`src\/components\/`: UI components/);

  const py = draftFromCode(fixture('python'));
  assert.deepEqual(py.info.languages, ['Python']);
  assert.deepEqual(py.info.stacks, ['python (uv)']);
  assert.deepEqual(py.info.frameworks, ['FastAPI']);
  assert.match(py.bodies.Stack, /Python >=3\.12/);
  assert.match(py.bodies.Stack, /- Database: SQLAlchemy, Alembic, PostgreSQL \(psycopg\)/);
  assert.equal(py.info.naming['.py'], 'snake_case');
  assert.equal(py.info.naming['Python:functions and variables'], 'snake_case');
  assert.equal(py.info.naming['Python:classes'], 'PascalCase');
  assert.match(py.bodies.Migrations, /Alembic/);
  assert.equal(py.bodies.Brand, NO_BRAND);

  const go = draftFromCode(fixture('go'));
  assert.deepEqual(go.info.languages, ['Go']);
  assert.deepEqual(go.info.stacks, ['go']);
  assert.deepEqual(go.info.frameworks, ['chi']);
  assert.match(go.bodies.Stack, /Go 1\.23 \(from go\.mod\)/);
  assert.match(go.bodies.Stack, /- Database: PostgreSQL \(pgx\)/);
  assert.equal(go.info.naming['.go'], 'snake_case');
  assert.match(go.bodies.Naming, /such as open_slots\.go/);
  assert.equal(go.info.naming['Go:functions'], 'PascalCase when exported, camelCase otherwise');
  assert.equal(go.info.naming['Go:types'], 'PascalCase');
  assert.match(go.bodies.Migrations, /Up and down SQL files/);
});

test('a draft from code leaves the questions only a person can answer', () => {
  const root = fixture('python');
  const r = runInit(root, { fromCode: true, log: () => {} });
  const text = readFileSync(join(root, '.sureship/rules.md'), 'utf8');
  const c = checkRules(text);
  assert.equal(c.filled, false);
  assert.deepEqual(c.fillProblems.map((p) => p.split(':')[0]), ['Stack', 'Off-limits']);
  assert.match(c.fillProblems[0], /Track/);
  assert.ok(r.written.includes('.sureship/rules.md'));
  assert.equal(r.concept, null);
});

test('--from-code adds the house rules to a rule file from 0.2 and keeps its review rules', async () => {
  const root = fixture('go');
  const old = '# Review rules for this project\n\n## Rules\n\n- Errors are wrapped with %w. See internal/booking.\n';
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/rules.md'), old);
  const lines = [];
  const r = runInit(root, { fromCode: true, log: (l) => lines.push(l) });
  assert.ok(r.written.includes('.sureship/rules.md'));
  assert.match(lines.join('\n'), /updated  \.sureship\/rules\.md: added the house-rule sections it was missing \(Stack, Naming, Folders, Migrations, Brand, Off-limits\)/);
  const text = readFileSync(join(root, '.sureship/rules.md'), 'utf8');
  assert.ok(text.includes('## Rules\n\n- Errors are wrapped with %w. See internal/booking.\n'));
  assert.match(text, /## Naming\n\n- \.go files: snake_case/);
  // --force never replaces the rule file
  runInit(root, { fromCode: true, force: true, log: () => {} });
  assert.equal(readFileSync(join(root, '.sureship/rules.md'), 'utf8'), text);
});

test('caseOf tells the styles apart and leaves one-word names out', () => {
  assert.equal(caseOf('user-profile'), 'kebab-case');
  assert.equal(caseOf('user_profile'), 'snake_case');
  assert.equal(caseOf('UserProfile'), 'PascalCase');
  assert.equal(caseOf('userProfile'), 'camelCase');
  assert.equal(caseOf('MAX_SIZE'), 'UPPER_SNAKE_CASE');
  assert.equal(caseOf('index'), null);
});

// ---- confirming -----------------------------------------------------------------

test('only a person at a terminal confirms the house rules', async () => {
  const root = repo({ '.sureship/rules.md': renderRulesFile(FILLED, REVIEW_RULES) });
  await assert.rejects(runRulesConfirm(root, { interactive: false, ask: async () => 'yes' }), /a person confirms the house rules: run `sureship rules confirm` yourself in a terminal/);
  await assert.rejects(runRulesConfirm(root, { interactive: true, ask: fakeAsk(['Ana', 'no']).ask, log: () => {} }), /nothing was confirmed/);
  assert.equal(runRulesCheck(root).confirmed, false);
  const { ask, asked } = fakeAsk(['Ana', 'yes']);
  const r = await runRulesConfirm(root, { interactive: true, ask, now: NOW, log: () => {} });
  assert.equal(r.ok, true);
  assert.match(asked[0], /Type your name to confirm these house rules \(Enter for Zach Owner\)/);
  assert.match(readFileSync(join(root, '.sureship/rules.md'), 'utf8'), /^Confirmed by Ana on 2026-12-15 \(sha256:/m);
  // an unfilled section is refused before anyone is asked
  const unfilled = repo({ '.sureship/rules.md': renderRulesFile({ ...FILLED, Brand: undefined }, REVIEW_RULES) });
  const none = fakeAsk([]);
  await assert.rejects(runRulesConfirm(unfilled, { interactive: true, ask: none.ask, log: () => {} }), /Brand: still has a line to fill in/);
  assert.equal(none.asked.length, 0);
  // inside an agent's shell or CI, nobody is at the terminal
  const tty = { isTTY: true };
  assert.equal(personAtTerminal({ stdin: tty, stdout: tty, env: {} }), true);
  assert.equal(personAtTerminal({ stdin: tty, stdout: tty, env: { CLAUDECODE: '1' } }), false);
  assert.equal(personAtTerminal({ stdin: tty, stdout: tty, env: { CI: 'true' } }), false);
  assert.equal(personAtTerminal({ stdin: {}, stdout: tty, env: {} }), false);
});

test('rules and init --new through the CLI', () => {
  const root = repo();
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', SURESHIP_SIGNING_KEY: '', SURESHIP_SIGNING_KEY_FILE: '', HOME: root };
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, env, encoding: 'utf8' });
  let r = run('rules', 'check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rules\.md is missing/);
  r = run('init', '--new');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /init --new asks questions: run it in a terminal, or pass --answers <file\.json>/);
  r = run('init', '--new', '--questions');
  assert.equal(r.status, 0);
  const qs = JSON.parse(r.stdout);
  assert.equal(qs.track, 'side');
  assert.ok(qs.questions.length <= 10);
  assert.equal(qs.questions.find((q) => q.key === 'size').recommended, 'side');
  writeFileSync(join(root, 'answers.json'), JSON.stringify({ building: 'Fasting tracker', users: 'People fasting', size: 'team' }));
  r = run('init', '--new', '--questions', '--answers', 'answers.json');
  assert.equal(JSON.parse(r.stdout).questions.length, 12);
  r = run('init', '--new', '--answers', 'answers.json', '--slug', 'fasting');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(root, '.sureship/work/fasting/concept.md')));
  r = run('rules', 'check', '--json');
  assert.equal(r.status, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.filled, true);
  assert.equal(j.confirmed, false);
  r = run('rules', 'confirm', '--by', 'Agent');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a person confirms the house rules/);
  assert.equal(run('rules', 'check').status, 1);
  r = run('init', '--new', '--from-code', '--answers', 'answers.json');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not both/);
  r = run('init', '--answers', 'answers.json');
  assert.match(r.stderr, /go with --new/);
});

test('the rule file template asks for every house-rule section', () => {
  const t = renderRulesFile({}, REVIEW_RULES);
  for (const n of SECTION_NAMES) assert.match(t, new RegExp(`## ${n}\\n\\n\\(to fill in\\)`));
  assert.ok(t.includes(TO_FILL));
  assert.equal(checkRules(confirmedRules()).ok, true);
});
