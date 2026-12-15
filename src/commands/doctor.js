// `sureship doctor` checks that a repo is set up so the gate really guards it: the settings,
// the reviewer key, the workflow that publishes the check, and whether that check is
// required on each guarded branch. Each problem comes with one plain reason and the fix.
// It changes nothing.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CONFIG_FILE, CHECK_CONTEXT, parseConfigText } from '../config.js';
import { loadSigningKey } from '../signing.js';
import { WORKFLOW_FILE } from './init.js';
import { runLessonsCheck } from './lessons.js';
import { tryGit } from '../git.js';

const OK = 'ok';
const WARN = 'warn';
const FAIL = 'fail';
const SKIP = 'skip';

const result = (area, status, reason, fix = null) => ({ area, status, reason, fix });

/** The settings, read and checked. Returns { config, raw, results }. config is null when unusable. */
export function checkSettings(root) {
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) {
    return { config: null, raw: null, results: [result('settings', FAIL, `${CONFIG_FILE} is missing, so Sureship has no settings here`, 'run `sureship init`')] };
  }
  const text = readFileSync(file, 'utf8');
  let config;
  try {
    config = parseConfigText(text, CONFIG_FILE);
  } catch (e) {
    return { config: null, raw: null, results: [result('settings', FAIL, e.message, `fix ${CONFIG_FILE}; the settings reference is in docs/config.md`)] };
  }
  const raw = JSON.parse(text);
  const out = [result('settings', OK, `${CONFIG_FILE} is valid: mode ${config.mode}, guarding ${config.baseBranches.join(', ')}`)];
  if (config.mode === 'off') out.push(result('settings', WARN, 'mode is "off", so the check passes every pull request', 'set "mode" to "enforce" (or "warn" to try it first)'));
  if (config.mode === 'warn') out.push(result('settings', WARN, 'mode is "warn", so the check reports problems but never blocks a merge', 'set "mode" to "enforce" when you are ready'));
  if (!config.gates.length) out.push(result('gates', WARN, 'no gates are set, so reviews have no build or test evidence', `add your build and test commands to "gates" in ${CONFIG_FILE}`));
  return { config, raw, results: out };
}

/** The reviewer keys in the settings and the signing key on this machine. */
export function checkKeys(config, env = process.env) {
  const out = [];
  if (!config.reviewers.keys.length) {
    out.push(result('reviewer keys', FAIL, 'reviewers.keys is empty, so no review can count and every pull request is blocked', 'run `sureship keys new` on the machine that runs reviews, then commit and merge the settings'));
  } else {
    out.push(result('reviewer keys', OK, `${config.reviewers.keys.length} reviewer key${config.reviewers.keys.length === 1 ? '' : 's'} listed: ${config.reviewers.keys.map((k) => `${k.name} (${k.keyId})`).join(', ')}`));
  }
  let key;
  try {
    key = loadSigningKey(env);
  } catch (e) {
    out.push(result('signing key', FAIL, `${e.message}, so reviews can't be signed here`, 'point SURESHIP_SIGNING_KEY_FILE at the right file, or make a new key with `sureship keys new --force` and replace the old one in reviewers.keys'));
    return out;
  }
  if (!key) {
    out.push(result('signing key', WARN, 'there is no reviewer signing key on this machine, so reviews can be prepared here but not submitted', 'if reviews run on this machine, run `sureship keys new`; otherwise nothing to do'));
    return out;
  }
  if (!config.reviewers.keys.some((k) => k.keyId === key.keyId)) {
    out.push(result('signing key', FAIL, `the signing key here (${key.keyId}, from ${key.source}) is not in reviewers.keys, so the check would ignore its reviews`, `add it to reviewers.keys (its public key is shown by \`sureship keys show\`), then commit and merge the settings`));
    return out;
  }
  if (isAbsolute(key.source) && existsSync(key.source) && process.platform !== 'win32') {
    const mode = statSync(key.source).mode & 0o777;
    if (mode & 0o077) {
      out.push(result('signing key', FAIL, `${key.source} can be read by other users on this machine (mode ${mode.toString(8)}), and anyone with it can sign a passing review`, `run \`chmod 600 ${key.source}\``));
      return out;
    }
  }
  out.push(result('signing key', OK, `signing key ${key.keyId} from ${key.source} is in reviewers.keys`));
  return out;
}

/** True when the workflow runs on this event, written as a key under `on:` or in an `on: [a, b]` list. */
function trigger(body, event) {
  return new RegExp(`^\\s*${event}\\s*:`, 'm').test(body) || new RegExp(`^\\s*['"]?on['"]?\\s*:.*\\b${event}\\b`, 'm').test(body);
}

/** The workflow that publishes the check. Text is the workflow file, or null when missing. */
export function checkWorkflow(text) {
  if (text === null) {
    return [result('workflow', FAIL, `${WORKFLOW_FILE} is missing, so nothing publishes the ${CHECK_CONTEXT} check`, 'run `sureship init`; it adds the workflow and keeps your other files')];
  }
  const out = [];
  const lines = text.split('\n').filter((l) => !/^\s*#/.test(l));
  const body = lines.join('\n');
  if (!/^\s*-?\s*uses:\s*['"]?agenticmind-sh\/sureship@/m.test(body)) {
    out.push(result('workflow', FAIL, `${WORKFLOW_FILE} doesn't run the Sureship action, so nothing publishes the ${CHECK_CONTEXT} check`, 'restore the step `uses: agenticmind-sh/sureship@v0.1`, or run `sureship init --force` to rewrite the file'));
  }
  if (!trigger(body, 'pull_request_target')) {
    out.push(result('workflow', FAIL, `${WORKFLOW_FILE} doesn't run on pull_request_target, so it can't post the check on pull requests from forks and reads settings from the pull request`, 'trigger it on `pull_request_target`, as `sureship init` writes it'));
  }
  if (!/^\s*statuses\s*:\s*write\b/m.test(body) && !/^\s*permissions\s*:\s*write-all\b/m.test(body)) {
    out.push(result('workflow', FAIL, `${WORKFLOW_FILE} doesn't grant "statuses: write", so the check can't be posted`, 'add `statuses: write` under `permissions:`'));
  }
  if (/uses:\s*['"]?actions\/checkout@/m.test(body)) {
    out.push(result('workflow', FAIL, `${WORKFLOW_FILE} checks out code in a pull_request_target workflow, which can run a pull request's code with write access`, 'remove the checkout step: the Sureship action needs no checkout'));
  }
  if (!trigger(body, 'issue_comment')) {
    out.push(result('workflow', WARN, `${WORKFLOW_FILE} doesn't run on issue_comment, so a new review doesn't update the check until the next push`, 'add the `issue_comment` trigger, as `sureship init` writes it'));
  }
  if (!out.some((r) => r.status === FAIL)) out.unshift(result('workflow', OK, `${WORKFLOW_FILE} publishes the ${CHECK_CONTEXT} check`));
  return out;
}

/** Whether the progress cache stays out of git. */
export function checkIgnore(root) {
  if (tryGit(['rev-parse', '--is-inside-work-tree'], root) !== 'true') return [];
  const ignored = tryGit(['check-ignore', '-q', '--no-index', '.sureship/state/x.json'], root) !== null;
  if (ignored) return [];
  return [result('progress cache', WARN, '.sureship/state/ is not ignored, so local progress could be committed and clash between people', 'add `state/` to .sureship/.gitignore')];
}

export function checkLessons(root) {
  const r = runLessonsCheck(root);
  if (!r.problems.length) return [];
  const n = r.problems.length;
  return [result('lessons', WARN, `${n} problem${n === 1 ? '' : 's'} in .sureship/lessons/, starting with: ${r.problems[0]}`, 'run `sureship lessons check` and fix what it lists')];
}

/** The settings and workflow on each guarded branch, and whether the check is required there. */
export async function checkGitHub(gh, config, raw) {
  const out = [];
  for (const branch of config.baseBranches) {
    let req;
    try {
      req = await gh.requiredChecks(branch);
    } catch (e) {
      out.push(result(`branch ${branch}`, WARN, `GitHub's branch rules for ${branch} could not be read: ${e.message}`, `check Settings > Branches and Settings > Rules on GitHub for the ${CHECK_CONTEXT} check`));
      continue;
    }
    if (!req.exists) {
      out.push(result(`branch ${branch}`, FAIL, `${branch} is in baseBranches but doesn't exist on GitHub (${gh.repo})`, `fix "baseBranches" in ${CONFIG_FILE}`));
      continue;
    }
    if (req.contexts.includes(CHECK_CONTEXT)) out.push(result(`branch ${branch}`, OK, `${CHECK_CONTEXT} is a required check on ${branch}`));
    else {
      out.push(result(`branch ${branch}`, FAIL, `${CHECK_CONTEXT} is not a required check on ${branch}, so a pull request can merge without a clean review`, `in GitHub, Settings > Branches (or Settings > Rules), require the "${CHECK_CONTEXT}" status check on ${branch}. A repository admin has to do this`));
    }
    // the check reads both files from the base branch
    try {
      const baseText = await gh.getFile(CONFIG_FILE, branch);
      let same = false;
      try {
        same = baseText !== null && isDeepStrictEqual(JSON.parse(baseText), raw);
      } catch {
        same = false;
      }
      if (baseText === null) out.push(result(`branch ${branch}`, WARN, `${CONFIG_FILE} isn't on ${branch} yet, and the check reads the settings from there`, `commit the settings and merge them into ${branch}`));
      else if (!same) out.push(result(`branch ${branch}`, WARN, `${CONFIG_FILE} here differs from the one on ${branch}, and the check goes by ${branch}'s`, `merge your changes to the settings into ${branch}, or pull ${branch} if it is newer`));
      const wf = await gh.getFile(WORKFLOW_FILE, branch);
      if (wf === null) out.push(result(`branch ${branch}`, WARN, `${WORKFLOW_FILE} isn't on ${branch} yet, and GitHub runs pull_request_target workflows from there`, `commit the workflow and merge it into ${branch}`));
    } catch (e) {
      out.push(result(`branch ${branch}`, WARN, `the files on ${branch} could not be read: ${e.message}`, 'run doctor again with a token that can read the repository'));
    }
  }
  return out;
}

export async function runDoctor({ root, gh = null, ghError = null, env = process.env }) {
  const s = checkSettings(root);
  const results = [...s.results];
  const wfFile = join(root, WORKFLOW_FILE);
  results.push(...checkWorkflow(existsSync(wfFile) ? readFileSync(wfFile, 'utf8') : null));
  if (s.config) results.push(...checkKeys(s.config, env));
  results.push(...checkIgnore(root));
  results.push(...checkLessons(root));
  if (!s.config) results.push(result('github', SKIP, 'GitHub was not checked, because the settings could not be read'));
  else if (!gh) results.push(result('github', SKIP, `GitHub was not checked: ${ghError || 'no access'}`, `run doctor again with GitHub access to check that ${CHECK_CONTEXT} is required`));
  else results.push(...(await checkGitHub(gh, s.config, s.raw)));
  return results;
}

const LABEL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };

export function renderDoctor(results) {
  const fails = results.filter((r) => r.status === FAIL).length;
  const warns = results.filter((r) => r.status === WARN).length;
  const head =
    fails || warns
      ? `sureship doctor: ${fails} problem${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}`
      : 'sureship doctor: everything checked is set up';
  const lines = [head];
  for (const r of results) {
    lines.push(`  ${LABEL[r.status]}  ${r.area}: ${r.reason}`);
    if (r.fix && r.status !== OK) lines.push(`        fix: ${r.fix}`);
  }
  return lines.join('\n');
}
