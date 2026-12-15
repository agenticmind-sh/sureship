// Entry point of the GitHub Action. It works out which pull request the event is about,
// computes the sureship/verdict result and publishes it as a commit status.

import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { GitHub } from './github.js';
import { runCheck } from './commands/check.js';
import { CHECK_CONTEXT } from './config.js';

export function prFromEvent(name, event) {
  if (event?.pull_request?.number) return event.pull_request.number;
  if (name === 'issue_comment' && event?.issue?.pull_request) return event.issue.number;
  return null;
}

export async function main(env = process.env, { fetch } = {}) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const number = prFromEvent(env.GITHUB_EVENT_NAME, event);
  if (!number) {
    console.log(`sureship: ${env.GITHUB_EVENT_NAME} is not about a pull request; nothing to do.`);
    return 0;
  }
  const token = env['INPUT_GITHUB-TOKEN'] || env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN;
  const gh = new GitHub({ token, repo: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL, fetch });
  const targetUrl = env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  try {
    const { result, markdown } = await runCheck(gh, number, { post: true, targetUrl, log: console.log });
    if (result) {
      console.log(markdown);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + '\n');
    }
    return 0;
  } catch (e) {
    console.log(`::error::sureship: ${e.message}`);
    // Fail closed: say on the pull request that the check could not run.
    try {
      const pr = await gh.getPR(number);
      await gh.createStatus(pr.headSha, { state: 'error', context: CHECK_CONTEXT, description: `Sureship could not run: ${e.message}`.slice(0, 140), targetUrl });
    } catch {
      // nothing more we can do; the job fails below
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
