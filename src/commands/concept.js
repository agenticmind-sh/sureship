// `sureship concept ready <name>`: is the concept ready for a person to confirm? Writes
// `status: ready` when it is.
// `sureship concept confirm <name>`: a person, at a terminal, confirms it. The confirmation
// records who, the commit and a digest of the file, signed with the reviewer key like a
// verdict, in confirmation.json next to the concept. It also passes the idea stage.
//
// Confirming is a person's act. The command asks on a terminal and refuses when nobody is
// there to answer (a script, CI or an agent's shell), so an agent can prepare the concept but
// can not confirm it.

import { digestOf, plainFile, readPlainText, writePlainText } from '../tree.js';
import { tryGit } from '../git.js';
import { assertValid } from '../schema.js';
import { loadSigningKey, signVerdict } from '../signing.js';
import { resolveRepo } from '../github.js';
import { loadConfig, rulesFileOf } from '../config.js';
import { PATHS, assertCanStart } from '../state.js';
import { loadWork, workFile, itemForWork, recordPass } from '../work.js';
import { personAtTerminal } from './rules.js';
import {
  CONCEPT_FILE,
  CONFIRMATION_FILE,
  CONFIRMATION_PREFIX,
  checkConceptReady,
  checkConfirmationRecord,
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
 * this file, the digest matches the file, the front matter says confirmed, and the signature
 * verifies against `keys` (the reviewer keys from the settings) for `repo`.
 * Returns { confirmed, reason, record }.
 */
export function conceptConfirmation(root, slug, { keys, repo, text } = {}) {
  const file = conceptFile(slug);
  let raw;
  let now = text;
  try {
    raw = readPlainText(root, workFile(slug, CONFIRMATION_FILE));
    if (now === undefined) now = readPlainText(root, file);
  } catch (e) {
    return { confirmed: false, reason: e.message, record: null };
  }
  if (now == null) return { confirmed: false, reason: `${file} is missing`, record: null };
  const c = checkConfirmationRecord(raw, { file, slug, digest: digestOf(Buffer.from(now, 'utf8')), keys, repo });
  if (!c.ok) return { confirmed: false, reason: c.reason, record: c.record };
  if (parseConcept(now).front?.status !== 'confirmed') return { confirmed: false, reason: `${file} does not say \`status: confirmed\``, record: c.record };
  return { confirmed: true, reason: null, record: c.record };
}

/** The reviewer keys and the repository a confirmation is checked against, as far as they can be found. */
export function signers(root, { config, env = process.env } = {}) {
  let keys = config?.reviewers?.keys;
  if (!keys) {
    try {
      keys = loadConfig(root).reviewers.keys;
    } catch {
      keys = undefined;
    }
  }
  return { keys, repo: resolveRepo(env, root) || undefined };
}

/** Check the concept and, when it passes, record `status: ready`. */
export function runConceptReady(root, { slug, config, env = process.env, log = console.log } = {}) {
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
    const c = conceptConfirmation(root, slug, { text, ...signers(root, { config, env }) });
    if (c.confirmed) {
      return { file, ok: true, status, verified: true, problems: [], notes: [...check.notes, `confirmed by ${c.record.by} and unchanged since`], changed: false, confirmation: c.record };
    }
    // a record for this very text whose signature doesn't check out here is left as it is
    // (the keys or the repository may be what's wrong here), but it is never reported as
    // confirmed: the idea stage won't count it either
    if (c.record && c.record.slug === slug && c.record.file === file && c.record.digest === digestOf(Buffer.from(text, 'utf8'))) {
      return {
        file,
        ok: true,
        status,
        verified: false,
        problems: [],
        notes: [...check.notes, `it says it was confirmed by ${c.record.by}, but that doesn't check out here: ${c.reason}. The idea stage won't count it until it does; a person can run \`sureship concept confirm ${slug}\` again.`],
        changed: false,
      };
    }
  }
  const changed = status !== 'ready';
  if (changed) writePlainText(root, file, setConceptStatus(text, 'ready'));
  log?.(`sureship concept: ${file} is ready. A person reads it and runs \`sureship concept confirm ${slug}\` in a terminal.`);
  return { file, ok: true, status: 'ready', problems: [], notes: check.notes, changed };
}

export function renderConceptReady(r) {
  const out = [];
  if (r.ok && r.status === 'confirmed' && r.verified) out.push(`sureship concept: ${r.file} is confirmed.`);
  else if (r.ok && r.status === 'confirmed') out.push(`sureship concept: ${r.file} is ready, and its confirmation is unverified.`);
  else if (r.ok) out.push(`sureship concept: ${r.file} is ready to confirm.`);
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
  let replaces = null;
  if (status === 'confirmed') {
    const c = conceptConfirmation(root, slug, { text, ...signers(root, { config, env }) });
    if (c.confirmed) throw new Error(`${file} was confirmed by ${c.record.by} and hasn't changed since: nothing to confirm`);
    // a record for this very text that doesn't check out may be confirmed again; anything
    // else (an edited file, another item's record) goes back through `concept ready` first
    const same = c.record && c.record.slug === slug && c.record.file === file && c.record.digest === digestOf(Buffer.from(text, 'utf8'));
    if (!same) throw new Error(`${c.reason}: run \`sureship concept ready ${slug}\` first`);
    replaces = c.reason;
  } else if (status !== 'ready') throw new Error(`${file} says \`status: ${status}\`: run \`sureship concept ready ${slug}\` first`);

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
  // both files are written only as plain files: refuse a link now, not halfway through
  const recFile = workFile(slug, CONFIRMATION_FILE);
  plainFile(root, file);
  plainFile(root, recFile);
  const onPath = PATHS[work.path].includes('idea');
  if (onPath) {
    const ctx = { root, rulesFile: rulesFileOf(root) };
    assertCanStart(itemForWork(root, work, ctx), 'idea', ctx);
  }

  // the whole file, as it will be signed, not only the sections the check reads
  log(`Concept in ${file}, as you are about to confirm it:\n`);
  log(text);
  for (const n of check.notes) log(n);
  if (replaces) log(`This replaces a confirmation that doesn't check out here: ${replaces}.`);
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
  assertValid(record, confirmationSchema, recFile);
  writePlainText(root, file, next);
  writePlainText(root, recFile, JSON.stringify(record, null, 2) + '\n');
  if (onPath) recordPass(root, slug, 'idea', { file, by: who, now });
  log(`sureship concept: confirmed by ${who} on ${commit.slice(0, 7)}. Commit ${file} and ${recFile}; editing the concept makes it unconfirmed again.`);
  if (!onPath) log(`  The ${work.path} path has no idea stage, so this confirmation is a record only.`);
  return { file, record, recFile, ideaPassed: onPath };
}

export { CONCEPT_FILE };
