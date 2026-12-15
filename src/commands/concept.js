// `sureship concept ready <name>`: is the concept ready for a person to confirm? Writes
// `status: ready` when it is.
// `sureship concept confirm <name>`: a person, at a terminal, confirms it. The confirmation
// records who, the commit and a digest of the file, signed with the reviewer key like a
// verdict, in confirmation.json next to the concept. It also passes the idea stage.
//
// Confirming is a person's act. The command asks on a terminal and refuses when nobody is
// there to answer (a script, CI or an agent's shell), so an agent can prepare the concept but
// can not confirm it.

import { digestOf, readPlainText, writePlainText } from '../tree.js';
import { tryGit } from '../git.js';
import { assertValid, validate } from '../schema.js';
import { loadSigningKey, signVerdict, verifyVerdict } from '../signing.js';
import { resolveRepo } from '../github.js';
import { loadConfig, rulesFileOf } from '../config.js';
import { PATHS, assertCanStart } from '../state.js';
import { loadWork, workFile, itemForWork, recordPass } from '../work.js';
import { personAtTerminal } from './rules.js';
import {
  CONCEPT_FILE,
  CONCEPT_SECTION_NAMES,
  CONFIRMATION_FILE,
  CONFIRMATION_PREFIX,
  checkConceptReady,
  confirmationSchema,
  parseConcept,
  setConceptStatus,
} from '../concept.js';

function workOrThrow(root, slug) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  return work;
}

export function conceptFile(slug) {
  return workFile(slug, CONCEPT_FILE);
}

/**
 * Whether the concept is confirmed as it is now: its confirmation.json is a valid record for
 * this file, the digest matches the file, the front matter says confirmed and, when `keys`
 * and `repo` are given, the signature verifies against those reviewer keys.
 * Returns { confirmed, reason, record }.
 */
export function conceptConfirmation(root, slug, { keys, repo, text } = {}) {
  const file = conceptFile(slug);
  const recFile = workFile(slug, CONFIRMATION_FILE);
  let raw;
  try {
    raw = readPlainText(root, recFile);
  } catch (e) {
    return { confirmed: false, reason: e.message, record: null };
  }
  if (raw == null) return { confirmed: false, reason: 'no person has confirmed it yet', record: null };
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return { confirmed: false, reason: `${recFile} is not valid JSON`, record: null };
  }
  const errors = validate(record, confirmationSchema, recFile);
  if (errors.length) return { confirmed: false, reason: `${recFile} is not a valid confirmation: ${errors[0]}`, record: null };
  if (record.slug !== slug || record.file !== file) return { confirmed: false, reason: `${recFile} confirms ${record.file}, not ${file}`, record };
  let now = text;
  if (now === undefined) {
    try {
      now = readPlainText(root, file);
    } catch (e) {
      return { confirmed: false, reason: e.message, record };
    }
  }
  if (now == null) return { confirmed: false, reason: `${file} is missing`, record };
  if (digestOf(Buffer.from(now, 'utf8')) !== record.digest) {
    return { confirmed: false, reason: `${file} changed after ${record.by} confirmed it, so it needs \`sureship concept ready\` and a new confirmation`, record };
  }
  if (parseConcept(now).front?.status !== 'confirmed') return { confirmed: false, reason: `${file} does not say \`status: confirmed\``, record };
  if (keys && repo) {
    const v = verifyVerdict(record, repo, keys, CONFIRMATION_PREFIX, { changed: 'the confirmation was edited after signing, or it was signed for another repository' });
    if (!v.ok) return { confirmed: false, reason: `the confirmation does not count: ${v.reason}`, record };
  }
  return { confirmed: true, reason: null, record };
}

/** Check the concept and, when it passes, record `status: ready`. */
export function runConceptReady(root, { slug, log = console.log } = {}) {
  workOrThrow(root, slug);
  const file = conceptFile(slug);
  let text;
  try {
    text = readPlainText(root, file);
  } catch (e) {
    return { file, ok: false, status: null, problems: [e.message], notes: [], changed: false };
  }
  const check = checkConceptReady(text, { file });
  const status = check.parsed?.front?.status ?? null;
  if (!check.ok) return { file, ok: false, status, problems: check.problems, notes: check.notes, changed: false };
  if (status === 'confirmed') {
    const c = conceptConfirmation(root, slug, { text });
    if (c.confirmed) {
      return { file, ok: true, status, problems: [], notes: [...check.notes, `confirmed by ${c.record.by} and unchanged since`], changed: false, confirmation: c.record };
    }
  }
  const changed = status !== 'ready';
  if (changed) writePlainText(root, file, setConceptStatus(text, 'ready'));
  log?.(`sureship concept: ${file} is ready. A person reads it and runs \`sureship concept confirm ${slug}\` in a terminal.`);
  return { file, ok: true, status: 'ready', problems: [], notes: check.notes, changed };
}

export function renderConceptReady(r) {
  const out = [];
  if (r.ok) out.push(`sureship concept: ${r.file} is ${r.status === 'confirmed' ? 'confirmed' : 'ready to confirm'}.`);
  else {
    out.push(`sureship concept: ${r.file} is not ready:`);
    for (const p of r.problems) out.push(`  - ${p}`);
  }
  for (const n of r.notes) out.push(`  ${n}`);
  return out.join('\n');
}

/**
 * A person confirms the concept. `ask(prompt)` asks at the terminal; `interactive` says
 * whether a person is there. Signs the confirmation with the reviewer key from `env`.
 */
export async function runConceptConfirm(root, { slug, config, by, ask, interactive = personAtTerminal(), now = new Date(), env = process.env, log = console.log } = {}) {
  if (!interactive || !ask) {
    throw new Error(`a person confirms the concept: run \`sureship concept confirm ${slug}\` yourself in a terminal (it asks you to type your name)`);
  }
  config ||= loadConfig(root);
  const work = workOrThrow(root, slug);
  const file = conceptFile(slug);
  const text = readPlainText(root, file);
  if (text == null) throw new Error(`${file} is missing: write it with the idea skill, then run \`sureship concept ready ${slug}\``);
  const check = checkConceptReady(text, { file });
  if (!check.ok) throw new Error(`${file} is not ready to confirm:\n${check.problems.map((p) => `  - ${p}`).join('\n')}`);
  const status = check.parsed.front.status;
  if (status === 'confirmed') {
    const c = conceptConfirmation(root, slug, { text });
    if (c.confirmed) throw new Error(`${file} was confirmed by ${c.record.by} and hasn't changed since: nothing to confirm`);
    throw new Error(`${c.reason}: run \`sureship concept ready ${slug}\` first`);
  }
  if (status !== 'ready') throw new Error(`${file} says \`status: ${status}\`: run \`sureship concept ready ${slug}\` first`);

  // everything that could refuse is checked before the person is asked or anything is written
  const repo = resolveRepo(env, root);
  if (!repo) throw new Error('the confirmation is signed for this GitHub repository, and Sureship cannot tell which it is: add an origin remote or set GITHUB_REPOSITORY=owner/name');
  const commit = tryGit(['rev-parse', '--verify', 'HEAD'], root);
  if (!commit) throw new Error('the confirmation records the commit the concept was written against, and this repository has no commit yet: commit the project first');
  const key = loadSigningKey(env);
  if (!key) throw new Error('the confirmation is signed with the reviewer key, and there is none here: set SURESHIP_SIGNING_KEY_FILE to the reviewer key, or run this where the key is');
  if (!(config?.reviewers?.keys || []).some((k) => k.keyId === key.keyId)) {
    throw new Error(`the reviewer key here (${key.keyId}) is not in reviewers.keys in .sureship/config.json, so its confirmation would not count`);
  }
  const onPath = PATHS[work.path].includes('idea');
  if (onPath) {
    const ctx = { root, rulesFile: rulesFileOf(root) };
    assertCanStart(itemForWork(root, work, ctx), 'idea', ctx);
  }

  log(`Concept in ${file}:\n`);
  for (const name of CONCEPT_SECTION_NAMES) log(`## ${name}\n${check.parsed.sections[name]}\n`);
  for (const n of check.notes) log(n);
  const suggested = (by || tryGit(['config', 'user.name'], root) || '').trim();
  const typed = String((await ask(`Type your name to confirm this concept${suggested ? ` (Enter for ${suggested})` : ''}: `)) ?? '').trim();
  const who = typed || suggested;
  if (!who) throw new Error('nothing was confirmed: no name was given');
  if (/[\r\n]/.test(who) || who.length > 200) throw new Error('nothing was confirmed: the name must be one line of 200 characters at most');
  const sure = String((await ask(`Confirm the concept above as ${who}? Type yes: `)) ?? '').trim().toLowerCase();
  if (!['y', 'yes'].includes(sure)) throw new Error('nothing was confirmed');

  const next = setConceptStatus(text, 'confirmed');
  const record = signVerdict(
    { schema: CONFIRMATION_PREFIX, slug, file, digest: digestOf(Buffer.from(next, 'utf8')), commit, by: who, at: now.toISOString() },
    repo,
    key,
    CONFIRMATION_PREFIX,
  );
  const recFile = workFile(slug, CONFIRMATION_FILE);
  assertValid(record, confirmationSchema, recFile);
  writePlainText(root, file, next);
  writePlainText(root, recFile, JSON.stringify(record, null, 2) + '\n');
  if (onPath) recordPass(root, slug, 'idea', { file, by: who, now });
  log(`sureship concept: confirmed by ${who} on ${commit.slice(0, 7)}. Commit ${file} and ${recFile}; editing the concept makes it unconfirmed again.`);
  if (!onPath) log(`  The ${work.path} path has no idea stage, so this confirmation is a record only.`);
  return { file, record, recFile, ideaPassed: onPath };
}

export { CONCEPT_FILE };
