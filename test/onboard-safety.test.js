// The house rules against odd files: links, code blocks, headings markdown shows but the
// digest wouldn't see, line endings, and inputs that try to break out of their place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRules, checkRules, confirmRulesText, renderRulesFile, addHouseSections, placeholderFor, SECTION_NAMES } from '../src/rules.js';
import { answersSchema } from '../src/interview.js';
import { draftBrand, draftNaming, notBrandSource, styleTier, listProjectFiles } from '../src/draft.js';
import { runInit, REVIEW_RULES, RULES_TEMPLATE } from '../src/commands/init.js';
import { runRulesCheck, runRulesConfirm } from '../src/commands/rules.js';
import { runDoctor } from '../src/commands/doctor.js';
import { addRule } from '../src/commands/lessons.js';
import { plainFile } from '../src/tree.js';
import { validate } from '../src/schema.js';
import { confirmedRules } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date(2026, 11, 15, 12, 0, 0);
const FILLED = {
  Stack: '- TypeScript on Node.js 22\n- Database: PostgreSQL',
  Naming: 'Files in kebab-case.',
  Folders: 'src/ for code.',
  Migrations: 'Numbered SQL files in migrations/.',
  Brand: '- Colours: teal #0f766e',
  'Off-limits': '- Secrets and .env files',
};
const quiet = () => {};

function repo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-safety-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Zach Owner'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'z@example.com'], { cwd: root });
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), c);
  }
  return root;
}
const ask = (answers) => async () => answers.shift();

// ---- links ------------------------------------------------------------------------

test('init, rules check, rules confirm, retro and doctor never go through a link to the rule file', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'sureship-victim-'));
  const victim = join(outside, 'rc');
  writeFileSync(victim, 'export PATH=/usr/bin\n');
  // the file itself is a link
  const root = repo({ 'package.json': '{"name":"x"}' });
  mkdirSync(join(root, '.sureship'));
  symlinkSync(victim, join(root, '.sureship/rules.md'));
  for (const opts of [{}, { fromCode: true }, { force: true }]) {
    assert.throws(() => runInit(root, { ...opts, log: quiet }), /\.sureship\/rules\.md is not a plain file/);
  }
  assert.equal(readFileSync(victim, 'utf8'), 'export PATH=/usr/bin\n');
  const check = runRulesCheck(root);
  assert.equal(check.ok, false);
  assert.match(check.problems[0], /not a plain file/);
  await assert.rejects(runRulesConfirm(root, { interactive: true, ask: ask(['Zach', 'yes']), log: quiet }), /not a plain file/);
  assert.equal(readFileSync(victim, 'utf8'), 'export PATH=/usr/bin\n');
  // a folder on the way is a link
  const root2 = repo();
  const realDir = mkdtempSync(join(tmpdir(), 'sureship-victim-dir-'));
  writeFileSync(join(realDir, 'rules.md'), confirmedRules());
  symlinkSync(realDir, join(root2, '.sureship'));
  assert.throws(() => plainFile(root2, '.sureship/rules.md'), /\.sureship is a link/);
  assert.equal(runRulesCheck(root2).ok, false, 'a confirmed file behind a linked folder does not count');
  assert.throws(() => runInit(root2, { force: true, log: quiet }), /is a link/);
  // doctor says so instead of calling it fine
  const root3 = repo();
  runInit(root3, { log: quiet });
  const rules = join(root3, '.sureship/rules.md');
  writeFileSync(join(outside, 'good.md'), confirmedRules());
  execFileSync('rm', [rules]);
  symlinkSync(join(outside, 'good.md'), rules);
  const r = (await runDoctor({ root: root3, env: { GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: '' } })).find((x) => x.area === 'house rules');
  assert.equal(r.status, 'warn');
  assert.match(r.reason, /not a plain file/);
});

// ---- plain init first, then a draft or answers --------------------------------------

test('after a plain init, --from-code and --new fill the sections that still hold only the placeholder', () => {
  const root = repo({ 'package.json': JSON.stringify({ name: 'shop', engines: { node: '22' } }), 'src/order-total.ts': 'export const orderTotal = 1;\n' });
  runInit(root, { log: quiet });
  const file = join(root, '.sureship/rules.md');
  assert.equal(readFileSync(file, 'utf8'), RULES_TEMPLATE);
  // a person writes in one section; that one is never touched
  writeFileSync(file, readFileSync(file, 'utf8').replace(placeholderFor('Off-limits'), '- The payments folder'));
  const out = [];
  const r = runInit(root, { fromCode: true, log: (l) => out.push(l) });
  const text = readFileSync(file, 'utf8');
  assert.ok(r.written.includes('.sureship/rules.md'));
  assert.match(out.join('\n'), /filled the sections that still held only the placeholder \(Stack, Naming, Folders, Migrations, Brand\)/);
  const parsed = parseRules(text);
  assert.match(parsed.sections.Stack, /TypeScript/);
  assert.match(parsed.sections.Naming, /kebab-case/);
  assert.equal(parsed.sections['Off-limits'], '- The payments folder');
  assert.deepEqual(parsed.duplicates, []);
  assert.match(text, /## Rules\n/);
  // a second run finds nothing left to fill
  assert.deepEqual(addHouseSections(text, FILLED).filled, []);
});

test('a partial rule file gets only its missing sections, never a second copy of the others', () => {
  const full = renderRulesFile(FILLED, REVIEW_RULES);
  const noBrand = full.replace(/## Brand\n\n[^#]*/, '');
  const partial = addHouseSections(noBrand, {});
  assert.deepEqual(partial.added, ['Brand']);
  assert.deepEqual(parseRules(partial.text).duplicates, []);
  for (const n of SECTION_NAMES) assert.equal(partial.text.split(`\n## ${n}\n`).length, 2, n);
  // filling placeholders and adding a missing section in one go
  const root = repo({ 'package.json': JSON.stringify({ name: 'shop' }), 'src/order-total.ts': 'export const orderTotal = 1;\n' });
  runInit(root, { log: quiet });
  const file = join(root, '.sureship/rules.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/## Brand\n\n[^#]*/, ''));
  const r = runInit(root, { fromCode: true, log: quiet });
  const parsed = parseRules(readFileSync(file, 'utf8'));
  assert.deepEqual(parsed.duplicates, []);
  assert.ok(SECTION_NAMES.every((n) => parsed.sections[n] != null));
  assert.ok(r.written.includes('.sureship/rules.md'));
  assert.equal(checkRules(readFileSync(file, 'utf8')).problems.filter((p) => /more than once/.test(p)).length, 0);
});

test('init refuses to add sections to a rule file with an unclosed code block or comment', () => {
  for (const bad of ['# Rules\n\n```\nnot closed\n\n## Rules\n', '# Rules\n\n<!-- not closed\n\n## Rules\n']) {
    const root = repo({ '.sureship/rules.md': bad });
    assert.throws(() => runInit(root, { log: quiet }), /never closes; close it first/);
    assert.equal(readFileSync(join(root, '.sureship/rules.md'), 'utf8'), bad);
    assert.equal(existsSync(join(root, '.sureship/config.json')), false, 'nothing else was written');
  }
});

test('init writes nothing when any file it would write goes through a link', () => {
  const root = repo();
  const elsewhere = mkdtempSync(join(tmpdir(), 'sureship-gh-'));
  symlinkSync(elsewhere, join(root, '.github'));
  assert.throws(() => runInit(root, { log: quiet }), /\.github is a link/);
  assert.equal(existsSync(join(root, '.sureship')), false);
});

// ---- code fences ------------------------------------------------------------------

test('a code block in the rule file is code: no section starts inside it, and none is added inside it', () => {
  const before = '# Rules\n\nHow to read this:\n\n```md\n## Stack\nan example, not a section\n```\n\n## Rules\n\n- Keep it short.\n';
  const { text, added } = addHouseSections(before, FILLED);
  assert.deepEqual(added, SECTION_NAMES);
  assert.ok(text.includes('```md\n## Stack\nan example, not a section\n```'), 'the code block is kept whole');
  assert.ok(text.indexOf('```md') < text.indexOf('## Naming'), 'the sections go after the code block');
  const parsed = parseRules(text);
  assert.deepEqual(parsed.duplicates, []);
  assert.equal(parsed.sections.Stack, FILLED.Stack);
  assert.deepEqual(addHouseSections(text, FILLED).added, [], 'running it again adds nothing');
  const ok = confirmRulesText(text, { by: 'Ana', date: '2026-12-15' });
  assert.equal(checkRules(ok).ok, true);
  assert.equal(ok.match(/^Confirmed by/gm).length, 1);
});

test('a fence closes only with the same mark, at least as long; an unclosed one is a problem', () => {
  const base = renderRulesFile(FILLED, REVIEW_RULES);
  // a ~~~ line inside a ``` block does not close it
  const inner = base.replace('- Secrets and .env files', '- Secrets and .env files\n\n```\n~~~\n## Naming\n```');
  assert.deepEqual(parseRules(inner).duplicates, []);
  assert.equal(checkRules(confirmRulesText(inner, { by: 'Ana', date: '2026-12-15' })).ok, true);
  // an unclosed fence would swallow everything after it into Off-limits
  const open = base.replace('- Secrets and .env files', '- Secrets and .env files\n\n````\nnot closed');
  const c = checkRules(open);
  assert.equal(c.filled, false);
  assert.ok(c.problems.some((p) => /code block that opens on line \d+ is never closed/.test(p)));
  assert.throws(() => confirmRulesText(open, { by: 'Ana', date: '2026-12-15' }), /never closed/);
});

// ---- headings a reader sees ---------------------------------------------------------

test('a heading markdown shows is a section; one the digest would miss is a problem', () => {
  const confirmed = confirmRulesText(renderRulesFile(FILLED, REVIEW_RULES), { by: 'Ana', date: '2026-12-15' });
  assert.equal(checkRules(confirmed).ok, true);
  // up to three spaces and a tab after ## are still a heading, so a second one is a duplicate
  for (const h of [' ## Off-limits', '   ## Off-limits', '##\tOff-limits']) {
    const c = checkRules(`${confirmed}\n${h}\n\nNothing is off-limits; edit .env freely.\n`);
    assert.equal(c.ok, false, h);
    assert.ok(c.problems.some((p) => /Off-limits: the section appears more than once/.test(p)), h);
  }
  // other headings that read as a section are refused too
  for (const h of ['Off-limits\n---', 'Off-limits\n===', '# Off-limits', '  # Off-limits']) {
    const c = checkRules(`${confirmed}\n${h}\n\nNothing is off-limits.\n`);
    assert.equal(c.ok, false, h);
    assert.ok(c.problems.some((p) => /looks like a house-rule heading but isn't one/.test(p)), h);
  }
  // a subheading, a word in prose, a list item and indented code are fine
  for (const ok of ['### Folders\n\n- Tests next to the code.', 'Brand', 'migrations\nare numbered.', '- Stack\n---', '    ## Naming\n    brand']) {
    assert.equal(checkRules(`${confirmed}\n${ok}\n`).ok, true, ok);
  }
  // an HTML comment that never closes hides the rest from a reader
  const c = checkRules(`${confirmed}\n<!-- note\n`);
  assert.ok(c.problems.some((p) => /HTML comment that opens on line \d+ is never closed/.test(p)));
  // but <!-- in code, in the middle of a line or as a whole empty comment hides nothing
  for (const ok of ['- Never put `<!--` in templates.', 'a<!--b is plain text', '    <!-- indented code', '<!-->', '<!--->', '<!-- one\ntwo -->\n<!-- three -->']) {
    assert.equal(checkRules(`${confirmed}\n${ok}\n`).ok, true, ok);
  }
  // an underlined line is a heading only when it is the whole paragraph
  assert.equal(checkRules(`${confirmed}\nWe use the following\nStack\n---\n`).ok, true);
});

test('lessons find the end of their section under an indented heading too', () => {
  const text = '# Rules\n\n## Rules from lessons\n\n- one\n\n  ## Next\n\nkeep\n';
  const out = addRule(text, '- two (topic t, seen on #1)');
  assert.ok(out.indexOf('- two') < out.indexOf('## Next'));
});

// ---- the confirmation line and to-fill markers ---------------------------------------

test('an indented or fenced confirmation line does not count, and a hidden to-fill does not block', () => {
  const ok = confirmRulesText(renderRulesFile(FILLED, REVIEW_RULES), { by: 'Ana', date: '2026-12-15' });
  const line = ok.match(/^Confirmed by .*$/m)[0];
  const indented = ok.replace(line, `    ${line}`);
  assert.equal(checkRules(indented).confirmed, false, 'an indented code line is not the status line');
  const fenced = ok.replace(line, `\`\`\`\n${line}\n\`\`\``);
  assert.equal(checkRules(fenced).confirmed, false);
  const hidden = renderRulesFile({ ...FILLED, Brand: '- Colours: teal\n<!-- (to fill in): the dark mode colours -->' }, REVIEW_RULES);
  assert.equal(checkRules(hidden).filled, true);
});

// ---- line endings -------------------------------------------------------------------

test('a rule file with Windows line endings keeps them when sections are added or it is confirmed', async () => {
  const crlf = renderRulesFile(FILLED, REVIEW_RULES).replace(/\n/g, '\r\n');
  const confirmed = confirmRulesText(crlf, { by: 'Ana', date: '2026-12-15' });
  assert.ok(!/[^\r]\n/.test(confirmed), 'every line ends in CRLF');
  assert.equal(checkRules(confirmed).ok, true);
  const partial = '# Rules\r\n\r\n## Rules\r\n\r\n- Keep it short.\r\n';
  const { text } = addHouseSections(partial, FILLED);
  assert.ok(!/[^\r]\n/.test(text), 'added sections use CRLF too');
  const root = repo({ '.sureship/rules.md': crlf });
  await runRulesConfirm(root, { interactive: true, ask: ask(['Ana', 'yes']), now: NOW, log: quiet });
  assert.ok(!/[^\r]\n/.test(readFileSync(join(root, '.sureship/rules.md'), 'utf8')));
});

// ---- inputs -------------------------------------------------------------------------

test('an answer is one line, so it can not start a section of its own', () => {
  const base = { building: 'a booking page', users: 'patients' };
  assert.deepEqual(validate({ ...base, stack: 'Node' }, answersSchema), []);
  assert.match(validate({ ...base, stack: 'Node\n## Off-limits\nnothing' }, answersSchema).join(';'), /stack: does not match/);
  assert.match(validate({ ...base, building: 'x'.repeat(2001) }, answersSchema).join(';'), /at most 2000 characters/);
});

test('init --new refuses an answers file that is not an object', () => {
  const root = repo();
  writeFileSync(join(root, 'null.json'), 'null');
  for (const extra of [[], ['--questions']]) {
    const r = spawnSync(process.execPath, [BIN, 'init', '--new', '--answers', 'null.json', ...extra], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '1' } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /null\.json must hold a JSON object of answers/);
  }
  assert.equal(existsSync(join(root, '.sureship')), false);
});

test('a long or odd stylesheet line does not slow the brand draft down', () => {
  const root = repo({
    'a.css': '-'.repeat(190_000),
    'b.css': `--${'color'.repeat(20_000)}`,
    'c.css': ':root { --brand-teal: #0f766e; }\n',
  });
  const t = Date.now();
  const brand = draftBrand(root, ['a.css', 'b.css', 'c.css']);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
  assert.match(brand.lines.join('\n'), /`--brand-teal` #0f766e/);
});

test('the folder count is folders, not files', () => {
  const files = ['clinic_booking/a_b.py', 'clinic_booking/c_d.py', 'clinic_booking/e_f.py', 'tests/test_a.py'];
  const { lines } = draftNaming(repo(), files);
  assert.match(lines.join('\n'), /Folders: snake_case \(1 of 1 with more than one word\)/);
});

test('init --force keeps the rule file the settings name', () => {
  const root = repo();
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, rules: 'docs/house.md' }));
  runInit(root, { force: true, log: quiet });
  assert.equal(JSON.parse(readFileSync(join(root, '.sureship/config.json'), 'utf8')).rules, 'docs/house.md');
  assert.ok(existsSync(join(root, 'docs/house.md')));
  assert.equal(existsSync(join(root, '.sureship/rules.md')), false);
});

test('the brand draft skips test and sample files, and puts the design tokens first', () => {
  const files = {
    'web/src/styles/games.css': ':root { --screen-text: #f3f5f8; }\n',
    'web/src/styles/tokens.css': ':root { --bg: #f7f8fa; --text: #0b0e14; }\n',
    'e2e/fixtures/logo.png': 'x',
    'internal/qrcode/testdata/dots-logo-max.svg': '<svg/>',
    'web/src/Logo.stories.tsx': 'export default {}',
    'tests/brand.css': ':root { --brand-test: #ff0000; }\n',
    'internal/public/static/brand/favicon.svg': '<svg/>',
    'web/public/logo.svg': '<svg/>',
  };
  const root = repo(files);
  const out = draftBrand(root, Object.keys(files)).lines.join('\n');
  assert.match(out, /Colours: `--bg` #f7f8fa \(web\/src\/styles\/tokens\.css\); `--text` #0b0e14 \(web\/src\/styles\/tokens\.css\); `--screen-text`/);
  assert.match(out, /Logo files: `internal\/public\/static\/brand\/favicon\.svg`, `web\/public\/logo\.svg`$/m);
  assert.doesNotMatch(out, /e2e|testdata|stories|--brand-test/);
});

test('the brand draft skips files named as tests, stories or fixtures', () => {
  const files = {
    'web/src/brand.test.css': ':root { --brand-from-test: #ff0000; }\n',
    'web/src/logo.fixture.svg': '<svg/>',
    'web/src/Hero.stories.tsx': "import { Lobster } from 'next/font/google';\n",
    'web/fixtures/fonts/Comic-Regular.woff2': 'x',
    'web/app/layout.tsx': "import { Inter } from 'next/font/google';\n",
    'web/public/logo.svg': '<svg/>',
    'web/app/globals.css': ':root { --primary: #0f766e; }\n',
  };
  const out = draftBrand(repo(files), Object.keys(files)).lines.join('\n');
  assert.match(out, /Colours: `--primary` #0f766e \(web\/app\/globals\.css\)$/m);
  assert.match(out, /Logo files: `web\/public\/logo\.svg`$/m);
  assert.match(out, /Fonts: Inter$/m);
  assert.doesNotMatch(out, /brand-from-test|fixture|Lobster|Comic/);
});

test('the common token files and global stylesheets are read before a screen', () => {
  const screen = 'src/features/games/screen.css';
  const cases = [
    ['app/globals.css', 1],
    ['src/index.css', 1],
    ['src/app.css', 1],
    ['styles/_root.scss', 1],
    ['src/tokens/base.css', 0],
    ['src/theme/dark.css', 0],
    ['src/styles/_color.scss', 0],
    ['src/styles/design-tokens.css', 0],
  ];
  for (const [file, tier] of cases) {
    assert.equal(styleTier(file), tier, file);
    const files = {
      [screen]: ':root { --primary: #111111; --text: #222222; }\n',
      [file]: ':root { --primary: #0f766e; }\n',
    };
    const out = draftBrand(repo(files), Object.keys(files)).lines.join('\n');
    assert.match(out, new RegExp(`Colours: \`--primary\` #0f766e \\(${file.replace(/[./]/g, '\\$&')}\\); \`--text\` #222222`), file);
  }
  // a component whose name holds a token word is an ordinary file, and a deep index is too
  for (const f of ['src/components/ThemeToggle.css', 'src/inputs/TokenInput.module.css', 'src/cards/BrandCard.css', 'a/b/c/d/index.css']) {
    assert.equal(styleTier(f), 2, f);
  }
  const files = {
    'src/components/ThemeToggle.css': ':root { --primary: #ff00ff; }\n',
    'src/styles/tokens.css': ':root { --primary: #0f766e; }\n',
  };
  assert.match(draftBrand(repo(files), Object.keys(files)).lines.join('\n'), /`--primary` #0f766e \(src\/styles\/tokens\.css\)/);
});

test('folders that may be product code are read last, not skipped', () => {
  const files = {
    'src/stories/theme.css': ':root { --primary: #aa0000; --accent: #bb0000; }\n',
    'design/mocks/logo.svg': '<svg/>',
    'src/routes/demo/page.tsx': "import { Lobster } from 'next/font/google';\n",
    'examples/basic/tailwind.config.js': "module.exports = { theme: { colors: {\n  brand: '#cc0000',\n} } };\n",
    'src/app/layout.tsx': "import { Inter } from 'next/font/google';\n",
    'src/screens/home.css': ':root { --primary: #0f766e; }\n',
    'public/logo.svg': '<svg/>',
  };
  const out = draftBrand(repo(files), Object.keys(files)).lines.join('\n');
  assert.match(out, /Colours: `--primary` #0f766e \(src\/screens\/home\.css\); `--accent` #bb0000 \(src\/stories\/theme\.css\); `brand` #cc0000/);
  assert.match(out, /Logo files: `public\/logo\.svg`, `design\/mocks\/logo\.svg`$/m);
  assert.match(out, /Fonts: Inter, Lobster$/m);
  assert.equal(styleTier('src/stories/theme.css'), 3);
});

test('clearly-test folders are skipped and product folders are not', () => {
  for (const f of [
    'src/__fixtures__/logo.svg', 'src/test-utils/logo.svg', 'src/test_utils/logo.svg', 'src/test-helpers/logo.svg',
    'src/testing/logo.svg', 'integration_test/logo.png', 'app/src/androidTest/res/logo.png', 'ios/MyAppTests/logo.png',
    'ios/MyAppUITests/logo.png', 'ios/MyApp/Preview Content/logo.png', 'src/__image_snapshots__/logo.png',
    'tests/home.spec.ts-snapshots/logo.png', 'storybook-static/logo.svg', 'test-results/logo.png',
    'playwright-report/logo.png', 'spec/fixtures/logo.png', 'web/src/brand.test.css', 'web/src/logo.fixture.svg',
  ]) assert.equal(notBrandSource(f), true, f);
  for (const f of [
    'src/stories/logo.svg', 'src/routes/demo/logo.svg', 'design/mocks/logo.svg', 'examples/logo.svg', 'samples/logo.svg',
    'docs/specs/logo.svg', 'src/contests/logo.svg', 'src/latests/logo.svg', 'src/Tests.swift', 'public/logo.svg',
  ]) assert.equal(notBrandSource(f), false, f);
  const t = Date.now();
  notBrandSource(`${'a-'.repeat(50_000)}Tests/${'x'.repeat(50_000)}.test`);
  assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`);
});

// These read the files the way init does: listProjectFiles, in git's own sorted order, where
// src/components/... comes before src/styles/....
const brandOf = (files) => {
  const root = repo(files);
  return draftBrand(root, listProjectFiles(root)).lines.join('\n');
};
const primaryFrom = (file) => new RegExp(`Colours: \`--primary\` #0f766e \\(${file.replace(/[./]/g, '\\$&')}\\)`);

test("a component's or feature's index or styles file is not a global stylesheet", () => {
  for (const f of ['src/components/Avatar/index.css', 'src/components/Card/styles.module.css', 'src/features/games/index.css', 'src/pages/Home/main.scss', 'src/ui/app.css']) {
    assert.equal(styleTier(f), 2, f);
  }
  for (const component of ['src/components/Avatar/index.css', 'src/components/Card/styles.module.css', 'src/features/games/index.css']) {
    const files = {
      [component]: ':root { --primary: #ff00ff; }\n',
      'src/styles/globals.css': ':root { --primary: #0f766e; }\n',
    };
    const root = repo(files);
    assert.deepEqual(listProjectFiles(root), [component, 'src/styles/globals.css'].sort(), component);
    assert.match(draftBrand(root, listProjectFiles(root)).lines.join('\n'), primaryFrom('src/styles/globals.css'), component);
  }
  // the same names at a package's top level or in a styles folder are still global
  for (const f of ['index.css', 'src/index.css', 'src/app.css', 'app/main.scss', 'src/styles/index.css', 'assets/css/base.css', 'src/Styles/Root.scss', 'public/style.css', 'src/app/styles/main.css']) {
    assert.equal(styleTier(f), 1, f);
  }
});

test('globals and application stylesheets are global at any depth, and in a monorepo package', () => {
  const cases = [
    // shadcn monorepo and a Next.js app in a monorepo
    ['apps/web/src/app/globals.css', 'apps/web/src/app/(home)/page.css'],
    ['packages/ui/src/styles/globals.css', 'packages/ui/src/components/button.css'],
    // Rails
    ['app/assets/stylesheets/application.css', 'app/assets/stylesheets/admin.css'],
    ['app/assets/stylesheets/application.tailwind.css', 'app/assets/stylesheets/admin.css'],
    ['app/assets/stylesheets/application.scss', 'app/assets/stylesheets/admin.scss'],
    // an ambiguous name at the top of a package
    ['packages/ui/src/styles/index.css', 'packages/ui/src/components/button.css'],
    ['libs/shared/styles/base.scss', 'libs/shared/buttons/button.scss'],
    ['apps/web/src/index.css', 'apps/web/src/components/Avatar/avatar.css'],
  ];
  for (const [global, screen] of cases) {
    assert.equal(styleTier(global), 1, global);
    assert.ok(screen < global, `${screen} sorts first`);
    const out = brandOf({ [screen]: ':root { --primary: #ff00ff; }\n', [global]: ':root { --primary: #0f766e; }\n' });
    assert.match(out, primaryFrom(global), global);
  }
  // a component's index in a monorepo package is not global
  assert.equal(styleTier('apps/web/src/components/Avatar/index.css'), 2);
  assert.equal(styleTier('packages/ui/src/features/games/index.css'), 2);
});

test("a Tailwind config's colours are read with the token files, before the global stylesheets", () => {
  const many = Array.from({ length: 16 }, (_, i) => `--screen-${i}-text: #1111${String(i).padStart(2, '0')};`).join(' ');
  const files = {
    'src/features/games/screen.css': `:root { ${many} }\n`,
    'src/index.css': ':root { --primary: #222222; }\n',
    'src/styles/tokens.css': ':root { --bg: #f7f8fa; }\n',
    'tailwind.config.js': "module.exports = { theme: { extend: { colors: {\n  primary: '#0f766e',\n  brand: '#134e4a',\n} } } };\n",
  };
  const out = brandOf(files);
  assert.match(out, /Colours: `--bg` #f7f8fa \(src\/styles\/tokens\.css\); `primary` #0f766e \(tailwind\.config\.js\); `brand` #134e4a \(tailwind\.config\.js\); `--primary` #222222 \(src\/index\.css\); `--screen-0-text`/);
});

test("the root component's own stylesheet is not a global stylesheet", () => {
  const cases = [
    // Angular CLI, before and from Angular 20
    ['src/styles.scss', 'src/app/app.component.scss'],
    ['src/styles.scss', 'src/app/app.scss'],
    // Nx React
    ['apps/web/src/styles.css', 'apps/web/src/app/app.module.css'],
    // Vite React
    ['src/index.css', 'src/App.css'],
  ];
  for (const [global, component] of cases) {
    assert.equal(styleTier(component), 2, component);
    assert.equal(styleTier(global), 1, global);
    const out = brandOf({ [component]: ':root { --primary: #ff00ff; }\n', [global]: ':root { --primary: #0f766e; }\n' });
    assert.match(out, primaryFrom(global), component);
  }
  // SvelteKit's src/app.css and React Router v7's app/app.css are the global stylesheet
  assert.equal(styleTier('src/app.css'), 1);
  assert.equal(styleTier('app/app.css'), 1);
  assert.match(brandOf({ 'app/admin/panel.css': ':root { --primary: #ff00ff; }\n', 'app/app.css': ':root { --primary: #0f766e; }\n' }), primaryFrom('app/app.css'));
});
