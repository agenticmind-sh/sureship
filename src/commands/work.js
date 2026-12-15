// `sureship work new <name>` makes a work item's folder and record.
// `sureship work link <name> <pr>` ties it to its pull request.

import { SUPPORTED_PATHS } from '../state.js';
import { createWork, linkWork, WORK_DIR } from '../work.js';
import { tryGit } from '../git.js';

export function runWorkNew(root, config, { slug, title, path, owner, pr, log = console.log }) {
  const chosen = path || config.path;
  if (!SUPPORTED_PATHS.includes(chosen)) {
    throw new Error(`path "${chosen}" is planned but not in this version yet. Use one of: ${SUPPORTED_PATHS.join(', ')}.`);
  }
  const who = owner || tryGit(['config', 'user.name'], root) || null;
  const { work, file } = createWork(root, { slug, title, path: chosen, owner: who, pr: pr || null });
  log(`sureship work: made "${work.slug}" on the ${work.path} path in ${WORK_DIR}/${work.slug}/. Commit it with the code.`);
  return { work, file };
}

export function runWorkLink(root, { slug, pr, log = console.log }) {
  const { work, changed } = linkWork(root, slug, pr);
  log(changed ? `sureship work: "${slug}" is now pull request #${pr}. Commit ${WORK_DIR}/${slug}/work.json.` : `sureship work: "${slug}" was already pull request #${pr}.`);
  return work;
}
