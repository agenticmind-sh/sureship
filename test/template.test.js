// M16, the rule-file template: the template every project starts its rules from, the note on
// a review rule that gives no reason, `sureship rules template`, and the examples that ship.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addHouseSections, checkRules, confirmRulesText, parseRules, placeholderFor, renderRulesFile, reviewRuleNotes, scan, visible, SECTION_NAMES, TO_FILL } from '../src/rules.js';
import { runRulesTemplate, ruleExamples } from '../src/commands/rules.js';
import { REVIEW_RULES } from '../src/commands/init.js';
import { brandOf } from '../src/polish.js';
import { normalizeConfig } from '../src/config.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const TEMPLATE = readFileSync(new URL('../templates/rules.md', import.meta.url), 'utf8');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-template-'));
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  return root;
}

/** The template with every section's placeholder line replaced. */
function filled(text) {
  let out = text;
  for (const name of SECTION_NAMES) out = out.replace(placeholderFor(name), name === 'Brand' ? '- Colours: #0F172A\n- Fonts: Inter' : `What is true of ${name} here.`);
  return out;
}

test('the template has the six house sections with the placeholders init writes, and is refused until filled', () => {
  const p = parseRules(TEMPLATE);
  for (const name of SECTION_NAMES) assert.ok(p.sections[name].startsWith(placeholderFor(name)), name);
  const r = checkRules(TEMPLATE);
  assert.equal(r.ok, false);
  assert.equal(r.fillProblems.length, 6);
  assert.ok(r.fillProblems.every((x) => x.includes(TO_FILL)));
  assert.match(r.problems.at(-1), /^not confirmed/);
  assert.deepEqual(r.notes, [], 'the example rule in the comment is no rule');
  // the template opens the way the file init writes does
  const init = renderRulesFile({}, REVIEW_RULES);
  assert.ok(TEMPLATE.startsWith(init.split('\n## ')[0].trimEnd() + '\n'));
  assert.deepEqual(scan(TEMPLATE).names, scan(init).names, 'the template has the headings init writes, in the same order');
});

test('the template, filled in and confirmed by a person, passes', () => {
  const text = confirmRulesText(filled(TEMPLATE), { by: 'Ana', date: '2026-12-16' });
  const r = checkRules(text);
  assert.equal(r.ok, true, r.problems.join('\n'));
  const brand = brandOf(text);
  assert.deepEqual(brand.fonts, ['inter']);
  assert.equal(brand.colours.length, 1);
});

test('a review rule that gives no reason is noted, and the note never stops work', () => {
  const rules = (body) => confirmRulesText(filled(TEMPLATE).replace(/\n## Rules\n[\s\S]*?(?=\n## Paths)/, `\n## Rules\n\n${body}\n`), { by: 'Ana', date: '2026-12-16' });
  const bare = rules('### Money\n- **Amounts are integers in cents.**\n- Dates are strings. Why: a Date shifts with the timezone.\n- Retries are idempotent,\n  because a replay must post nothing twice.');
  const r = checkRules(bare);
  assert.equal(r.ok, true);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /^Rules: "\*\*Amounts are integers in cents\.\*\*" gives no reason/);
  // in a comment, a code block or another section, it is no rule
  const hidden = rules('<!--\n- Not a rule.\n-->\n```\n- also not one\n```\n- Kept. Why: shown.');
  assert.deepEqual(reviewRuleNotes(hidden), []);
  assert.deepEqual(reviewRuleNotes(`${hidden}\n## Rules from lessons\n\n- A lesson line with no reason\n`), []);
  // the plain file init writes has no rule without a reason
  assert.deepEqual(reviewRuleNotes(renderRulesFile({}, REVIEW_RULES)), []);
});

test('`sureship rules template` prints the template, and writes it only to a new file', () => {
  const root = project();
  assert.equal(runRulesTemplate(root).text, TEMPLATE);
  const r = runRulesTemplate(root, { out: '.sureship/rules.md' });
  assert.equal(r.wrote, '.sureship/rules.md');
  assert.equal(readFileSync(join(root, '.sureship/rules.md'), 'utf8'), TEMPLATE);
  // never over a file that is there, and never through a link or out of the project
  writeFileSync(join(root, '.sureship/rules.md'), 'mine\n');
  assert.throws(() => runRulesTemplate(root, { out: '.sureship/rules.md' }), /already exists; Sureship never writes over a rule file/);
  assert.equal(readFileSync(join(root, '.sureship/rules.md'), 'utf8'), 'mine\n');
  symlinkSync(join(root, '.sureship/rules.md'), join(root, 'link.md'));
  assert.throws(() => runRulesTemplate(root, { out: 'link.md' }), /link/);
  assert.throws(() => runRulesTemplate(root, { out: '../outside.md' }));
  assert.throws(() => runRulesTemplate(root, { example: 'nope' }), /there is no rules example called "nope"/);
  assert.throws(() => runRulesTemplate(root, { example: '../../templates' }), /there is no rules example/);
});

test('the CLI prints the template, lists the examples, and writes a new rule file', () => {
  const root = project();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8' });
  const printed = run('rules', 'template');
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, TEMPLATE);
  const listed = run('rules', 'template', '--list');
  assert.equal(listed.status, 0);
  assert.deepEqual(listed.stdout.trim().split('\n').filter((l) => !l.startsWith('sureship')), ruleExamples());
  const wrote = run('rules', 'template', '--out', 'rules.md');
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.match(wrote.stdout, /wrote templates\/rules\.md to rules\.md/);
  const again = run('rules', 'template', '--out', 'rules.md');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  assert.equal(run('rules', 'template', '--example').status, 1);
});

test('every example that ships is filled in, gives every rule a reason, and its sign-off paths are a valid setting', () => {
  const dir = fileURLToPath(new URL('../examples/rules/', import.meta.url));
  const names = existsSync(dir) ? ruleExamples() : [];
  for (const name of names) {
    const { text } = runRulesTemplate(null, { example: name });
    const r = checkRules(text);
    assert.equal(r.filled, true, `${name}: ${r.fillProblems.join('; ')}`);
    assert.equal(r.confirmed, false, `${name}: an example is never confirmed; each project confirms its own`);
    const brand = brandOf(text);
    // "no brand yet" is a note by design; any other note is a rule the example got wrong
    assert.deepEqual(r.notes.filter((n) => !(brand.none && /^Brand: there is no brand yet/.test(n))), [], name);
    assert.ok(brand.none || (brand.colours?.length && brand.fonts?.length), `${name}: the Brand section names colours and fonts`);
    // the sign-off section carries the config setting in a json block
    const json = /## Paths that need a person's sign-off[\s\S]*?```json\n([\s\S]*?)\n```/.exec(text);
    assert.ok(json, `${name}: the sign-off section shows its risk.humanSignoff setting`);
    const cfg = normalizeConfig({ version: 1, ...JSON.parse(json[1]) });
    assert.ok(cfg.risk.humanSignoff.length > 0, name);
  }
});

test('the guidance comments count toward the confirmation, as the template says', () => {
  const strip = (t) => t.replace(/\n<!--[\s\S]*?-->\n/g, '\n');
  const confirmed = confirmRulesText(filled(TEMPLATE), { by: 'Ana', date: '2026-12-16' });
  assert.equal(checkRules(confirmed).ok, true);
  const later = checkRules(strip(confirmed));
  assert.equal(later.ok, false, 'deleting a comment after the confirmation is an edit');
  assert.match(later.problems.join('\n'), /changed after Ana confirmed them/);
  assert.equal(checkRules(confirmRulesText(strip(filled(TEMPLATE)), { by: 'Ana', date: '2026-12-16' })).ok, true, 'deleted first, then confirmed');
});

test('init fills the sections of a file written from the template, and never one someone wrote in', () => {
  const bodies = { Stack: '- Go 1.25', Folders: '- cmd/ for binaries' };
  const mine = TEMPLATE.replace(placeholderFor('Folders'), 'Ours: src/ only.');
  const r = addHouseSections(mine, bodies);
  assert.deepEqual(r.filled, ['Stack']);
  const p = parseRules(r.text);
  assert.equal(visible(p.sections.Stack), '- Go 1.25');
  assert.match(p.sections.Folders, /^Ours: src\/ only\./);
  assert.ok(p.sections.Naming.startsWith(placeholderFor('Naming')), 'a section init has no answer for keeps its placeholder and its note');
});

test('--out takes only a new .md file in the project, outside .git', () => {
  const root = project();
  mkdirSync(join(root, 'docs'));
  assert.throws(() => runRulesTemplate(root, { out: 'rules.txt' }), /ends in \.md/);
  assert.throws(() => runRulesTemplate(root, { out: '.git/hooks/pre-commit.md' }), /never writes inside \.git/);
  assert.throws(() => runRulesTemplate(root, { out: join(root, 'abs.md') }));
  assert.throws(() => runRulesTemplate(root, { out: 'docs' }));
  assert.equal(existsSync(join(root, 'abs.md')), false);
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8' });
  const both = run('rules', 'template', '--list', '--out', 'x.md');
  assert.equal(both.status, 1);
  assert.match(both.stderr, /--list goes alone/);
  assert.equal(existsSync(join(root, 'x.md')), false);
  const other = run('rules', 'template', '--out', 'docs/rules.md');
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stdout, /set "rules": "docs\/rules\.md" in \.sureship\/config\.json/);
  const main = run('rules', 'template', '--out', '.sureship/rules.md');
  assert.doesNotMatch(main.stdout, /set "rules"/);
});

test('the note on a rule with no reason reads lists the way markdown does', () => {
  const notes = (list) => reviewRuleNotes(`# Rules\n\n## Rules\n\n${list}\n`);
  assert.deepEqual(notes('- Parent. Why: x.\n  - child detail'), [], 'a nested item belongs to its parent');
  assert.deepEqual(notes('- Rule A.\n\n  Why: a reason in a second paragraph.'), [], 'a loose item keeps its reason');
  assert.deepEqual(notes('- Rule B, written over two lines\nbecause it is long.'), [], 'a lazy continuation keeps its reason');
  assert.deepEqual(notes('- One. Why: x.\n\n* * *\n\n- Two. Why: y.'), [], 'a thematic break is no rule');
  assert.deepEqual(notes('- [ ] Ship it.'), ['Rules: "Ship it." gives no reason. Say why it matters (Why: ...), so the reviewer can judge a case the rule didn\'t foresee.']);
  assert.match(notes('Some words first.\n\n  - Two.')[0] ?? '', /^Rules: "Two\."/, 'an indented marker is stripped too');
  assert.equal(notes('1. First.\r\n2) Second, because.').length, 1);
});

test("init keeps a person's comments when it fills a placeholder, and the list reader counts columns", () => {
  const note = '<!-- TODO(ana): Go 1.25 and Postgres 16, ask about CI -->';
  const mine = TEMPLATE.replace(placeholderFor('Stack'), `${placeholderFor('Stack')}\n${note}`);
  const r = addHouseSections(mine, { Stack: '- Go 1.25' });
  assert.deepEqual(r.filled, ['Stack']);
  assert.ok(r.text.includes(note), 'the comment stays');
  assert.equal(visible(parseRules(r.text).sections.Stack), '- Go 1.25');
  assert.ok(!r.text.includes(placeholderFor('Stack')));
  // a placeholder written inside a comment only is no placeholder line: nothing replaced
  const hidden = TEMPLATE.replace(placeholderFor('Naming'), `<!-- ${placeholderFor('Naming')} -->`);
  assert.equal(addHouseSections(hidden, { Naming: 'x' }).filled.includes('Naming'), false);
  const notes = (list) => reviewRuleNotes(`# Rules\n\n## Rules\n\n${list}\n`);
  assert.deepEqual(notes('- Rule.\n\n\tWhy: a tab is four columns.'), []);
  assert.deepEqual(notes('-     Rule. Why: x.\n  - child'), [], 'five spaces after a marker: the text starts one after it');
  assert.deepEqual(notes('- Fixes the bug in\n#123 because the id was wrong.'), [], 'a # that is no heading continues the item');
  assert.deepEqual(notes('    - code, not a rule'), [], 'an indented first line is code');
});

test('a broken config never stops the template from being written', () => {
  const root = project();
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), '{ not json');
  const r = spawnSync(process.execPath, [BIN, 'rules', 'template', '--out', 'docs/r.md'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /To use this file, set "rules": "docs\/r\.md"/);
  assert.ok(existsSync(join(root, 'docs/r.md')));
});

test('rules check names every line left to fill in, not only the first in a section', () => {
  const text = filled(TEMPLATE).replace('What is true of Stack here.', `- Runs on: ${TO_FILL}: where it runs\n- Language: Go\n- Track: ${TO_FILL}: Lite, Standard or Program`);
  const r = checkRules(text);
  assert.equal(r.filled, false);
  assert.deepEqual(r.fillProblems, [`Stack: still has a line to fill in: - Runs on: ${TO_FILL}: where it runs`, `Stack: still has a line to fill in: - Track: ${TO_FILL}: Lite, Standard or Program`]);
  assert.equal(checkRules(filled(TEMPLATE)).filled, true, 'and passes once every line is filled');
});
