// `sureship rules check`: are the house rules filled in and confirmed by a person?
// `sureship rules confirm`: a person, at a terminal, confirms them as they are now.
//
// Confirming is a person's act, like accepting a draft rule. The command asks for it on a
// terminal and refuses when nobody is there to answer (a script, CI or an agent's shell), so
// an agent can prepare the rules but can not confirm them.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rulesFileOf } from '../config.js';
import { readPlainText, writePlainText } from '../tree.js';
import { tryGit } from '../git.js';
import { checkRules, confirmRulesText, parseRules, SECTION_NAMES } from '../rules.js';

export { rulesFileOf };

/** The rule file's text, null when it isn't there. Throws when it is a link or a folder. */
export function readRules(root, file) {
  return readPlainText(root, file);
}

export function runRulesCheck(root, { file = rulesFileOf(root) } = {}) {
  let text;
  try {
    text = readRules(root, file);
  } catch (e) {
    return { file, ok: false, filled: false, confirmed: false, problems: [e.message], fillProblems: [e.message], notes: [], parsed: null };
  }
  return { file, ...checkRules(text, { file }) };
}

export function renderRulesCheck(r) {
  const out = [];
  if (r.ok) {
    const c = r.parsed.confirmation;
    out.push(`sureship rules: the house rules in ${r.file} are filled in and confirmed by ${c.by} on ${c.date}.`);
  } else {
    out.push(`sureship rules: the house rules in ${r.file} are not ready, so new work can't start:`);
    for (const p of r.problems) out.push(`  - ${p}`);
  }
  for (const n of r.notes) out.push(`  ${n}`);
  return out.join('\n');
}

/** Local date as YYYY-MM-DD. */
function day(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Whether a person can answer here: both ends a terminal, and not inside an agent's shell. */
export function personAtTerminal({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  if (env.CLAUDECODE || env.CI) return false;
  return Boolean(stdin.isTTY && stdout.isTTY);
}

/**
 * Confirm the house rules. `ask(prompt)` asks the person at the terminal and returns their
 * answer; `interactive` says whether a person is there. Writes the confirmation line.
 */
export async function runRulesConfirm(root, { file = rulesFileOf(root), by, ask, interactive = personAtTerminal(), now = new Date(), log = console.log } = {}) {
  if (!interactive || !ask) {
    throw new Error('a person confirms the house rules: run `sureship rules confirm` yourself in a terminal (it asks you to type your name)');
  }
  const text = readRules(root, file);
  if (text == null) throw new Error(`${file} is missing: run \`sureship init --new\` or \`sureship init --from-code\` first`);
  const before = checkRules(text, { file });
  if (!before.filled) throw new Error(`the house rules in ${file} are not ready to confirm:\n${before.fillProblems.map((p) => `  - ${p}`).join('\n')}`);
  if (before.ok) log(`The house rules were confirmed by ${before.parsed.confirmation.by} on ${before.parsed.confirmation.date} and haven't changed since.`);
  const parsed = parseRules(text);
  log(`House rules in ${file}:\n`);
  for (const name of SECTION_NAMES) log(`## ${name}\n${parsed.sections[name]}\n`);
  for (const n of before.notes) log(n);
  const suggested = (by || tryGit(['config', 'user.name'], root) || '').trim();
  const typed = String((await ask(`Type your name to confirm these house rules${suggested ? ` (Enter for ${suggested})` : ''}: `)) ?? '').trim();
  const who = typed || suggested;
  if (!who) throw new Error('nothing was confirmed: no name was given');
  const sure = String((await ask(`Confirm the house rules above as ${who}? Type yes: `)) ?? '').trim().toLowerCase();
  if (!['y', 'yes'].includes(sure)) throw new Error('nothing was confirmed');
  const next = confirmRulesText(text, { by: who, date: day(now) });
  writePlainText(root, file, next);
  const after = checkRules(next, { file });
  log(`sureship rules: confirmed by ${who}. Commit ${file}; editing a house-rule section makes it unconfirmed again.`);
  return { file, ...after };
}

// `sureship rules template`: the template for a project's rule file, or a filled-in example.
const TEMPLATE_URL = new URL('../../templates/rules.md', import.meta.url);
const EXAMPLES_URL = new URL('../../examples/rules/', import.meta.url);
const EXAMPLE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The examples that ship with Sureship, by name: examples/rules/<name>/rules.md. */
export function ruleExamples() {
  let names;
  try {
    names = readdirSync(EXAMPLES_URL, { withFileTypes: true }).filter((d) => d.isDirectory() && EXAMPLE_NAME.test(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
  return names.filter((n) => existsSync(new URL(`${n}/rules.md`, EXAMPLES_URL))).sort();
}

/**
 * The template's text, or an example's with `example`. With `out`, write it to that path in
 * the project, which must not exist yet. Returns { text, source, wrote }.
 */
export function runRulesTemplate(root, { example = null, out = null } = {}) {
  let url = TEMPLATE_URL;
  let source = 'templates/rules.md';
  if (example != null) {
    const names = ruleExamples();
    if (!EXAMPLE_NAME.test(String(example)) || !names.includes(example)) {
      throw new Error(`there is no rules example called "${example}"; the examples are: ${names.join(', ') || 'none'}`);
    }
    url = new URL(`${example}/rules.md`, EXAMPLES_URL);
    source = `examples/rules/${example}/rules.md`;
  }
  const text = readFileSync(url, 'utf8');
  if (out == null) return { text, source, wrote: null };
  const rel = String(out).replace(/\\/g, '/');
  if (!/\.md$/i.test(rel)) throw new Error(`--out ${out}: a rule file is markdown, so its name ends in .md`);
  if (/(^|\/)\.git(\/|$)/i.test(rel)) throw new Error(`--out ${out}: Sureship never writes inside .git`);
  const exists = `${out} already exists; Sureship never writes over a rule file. Move it, or print the template and copy what you need`;
  if (readPlainText(root, rel) != null) throw new Error(exists);
  try {
    writePlainText(root, rel, text, { exclusive: true });
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(exists);
    throw e;
  }
  return { text, source, wrote: rel };
}
