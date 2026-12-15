// `sureship work new <name>` makes a work item's folder and record.
// `sureship work link <name> <pr>` ties it to its pull request.

import { PATHS, STAGE_INFO, SUPPORTED_PATHS } from '../state.js';
import { createWork, linkWork, workFile, WORK_DIR } from '../work.js';
import { readPlainText, writePlainText } from '../tree.js';
import { blankConcept, CONCEPT_FILE } from '../concept.js';
import { tryGit } from '../git.js';

/**
 * Paths a work item can start on. The full path starts with the idea stage, which this
 * version runs; the stages after it say when they arrive.
 */
export const STARTABLE_PATHS = Object.freeze([...new Set([...SUPPORTED_PATHS, 'full'])]);

export function runWorkNew(root, config, { slug, title, path, owner, pr, log = console.log }) {
  const chosen = path || config.path;
  if (!STARTABLE_PATHS.includes(chosen)) {
    throw new Error(`path "${chosen}" is planned but not in this version yet. Use one of: ${STARTABLE_PATHS.join(', ')}.`);
  }
  const who = owner || tryGit(['config', 'user.name'], root) || null;
  const { work, file } = createWork(root, { slug, title, path: chosen, owner: who, pr: pr || null });
  let concept = null;
  if (PATHS[work.path].includes('idea')) {
    concept = workFile(work.slug, CONCEPT_FILE);
    if (readPlainText(root, concept) == null) writePlainText(root, concept, blankConcept(work.title));
  }
  log(`sureship work: made "${work.slug}" on the ${work.path} path in ${WORK_DIR}/${work.slug}/. Commit it with the code.`);
  if (concept) {
    log(`  The concept to fill in is ${concept}: the idea skill (/sureship:idea) writes it with you, then \`sureship concept ready ${work.slug}\`.`);
    const later = SUPPORTED_PATHS.includes(work.path) ? [] : PATHS[work.path].filter((st) => STAGE_INFO[st].arrives);
    if (later.length) log(`  This version runs the idea stage; ${later.join(', ')} arrive in later releases.`);
  }
  return { work, file, concept };
}

export function runWorkLink(root, { slug, pr, log = console.log }) {
  const { work, changed } = linkWork(root, slug, pr);
  log(changed ? `sureship work: "${slug}" is now pull request #${pr}. Commit ${WORK_DIR}/${slug}/work.json.` : `sureship work: "${slug}" was already pull request #${pr}.`);
  return work;
}
