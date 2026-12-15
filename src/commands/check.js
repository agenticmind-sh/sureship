// `sureship check <pr>`: work out the sureship/verdict result for a pull request and,
// with --post, publish it as a commit status. The GitHub Action runs this on every
// pull request event. Settings are read from the base branch, never from the PR itself.

import { parseConfigText, CONFIG_FILE, CHECK_CONTEXT } from '../config.js';
import { evaluate, report, clip } from '../gate.js';
import { gatherFacts } from '../github.js';

export async function loadBaseConfig(gh, baseRef) {
  const text = await gh.getFile(CONFIG_FILE, baseRef);
  if (text == null) return { config: null, error: `no ${CONFIG_FILE} on ${baseRef}: run \`npx sureship init\` and merge it first` };
  try {
    return { config: parseConfigText(text, `${CONFIG_FILE} on ${baseRef}`) };
  } catch (e) {
    return { config: null, error: e.message };
  }
}

/** Returns { result, markdown, posted }. */
export async function runCheck(gh, number, { post = false, targetUrl, log = () => {} } = {}) {
  const pr = await gh.getPR(number);
  if (pr.state !== 'open') {
    log(`#${number} is ${pr.merged ? 'merged' : 'closed'}; nothing to check.`);
    return { result: null, markdown: '', posted: false };
  }
  const { config, error } = await loadBaseConfig(gh, pr.baseRef);
  let result;
  if (!config) {
    result = { mode: 'enforce', ok: false, state: 'failure', description: clip(error), problems: [error], notes: [] };
  } else {
    const facts = await gatherFacts(gh, config, number, pr);
    result = evaluate(config, facts);
  }
  const markdown = report(number, result);
  let posted = false;
  if (post) {
    await gh.createStatus(pr.headSha, { state: result.state, context: CHECK_CONTEXT, description: result.description, targetUrl });
    posted = true;
  }
  return { result, markdown, posted, headSha: pr.headSha };
}
