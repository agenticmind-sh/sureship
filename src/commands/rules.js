// `sureship rules check`: are the house rules filled in and confirmed by a person?
// `sureship rules confirm`: a person, at a terminal, confirms them as they are now.
//
// Confirming is a person's act, like accepting a draft rule. The command asks for it on a
// terminal and refuses when nobody is there to answer (a script, CI or an agent's shell), so
// an agent can prepare the rules but can not confirm them.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, loadConfig } from '../config.js';
import { insideProject } from '../tree.js';
import { tryGit } from '../git.js';
import { checkRules, confirmRulesText, parseRules, SECTION_NAMES, DEFAULT_RULES_FILE } from '../rules.js';

/** The rule file the settings name, or the default. Broken settings are an error here: they decide the file. */
export function rulesFileOf(root) {
  if (!existsSync(join(root, CONFIG_FILE))) return DEFAULT_RULES_FILE;
  return insideProject(loadConfig(root).rules || DEFAULT_RULES_FILE);
}

function readRules(root, file) {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    return null;
  }
}

export function runRulesCheck(root, { file = rulesFileOf(root) } = {}) {
  const text = readRules(root, file);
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
  writeFileSync(join(root, file), next);
  const after = checkRules(next, { file });
  log(`sureship rules: confirmed by ${who}. Commit ${file}; editing a house-rule section makes it unconfirmed again.`);
  return { file, ...after };
}
