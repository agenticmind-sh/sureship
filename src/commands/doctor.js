// `sureship doctor` checks that a repo is set up so the gate really guards it: the settings,
// the reviewer key, the workflow that publishes the check, and whether that check is
// required on each guarded branch. Each problem comes with one plain reason and the fix.
// It changes nothing.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CONFIG_FILE, CHECK_CONTEXT, parseConfigText } from '../config.js';
import { loadSigningKey } from '../signing.js';
import { WORKFLOW_FILE } from './init.js';
import { runLessonsCheck } from './lessons.js';
import { checkRules, DEFAULT_RULES_FILE } from '../rules.js';
import { insideProject, readPlainText } from '../tree.js';
import { PATHS } from '../state.js';
import { listWork } from '../work.js';
import { tryGit } from '../git.js';
import { findSkill, INSTALL_HINT } from '../security.js';

const OK = 'ok';
const WARN = 'warn';
const FAIL = 'fail';
const SKIP = 'skip';

const result = (area, status, reason, fix = null) => ({ area, status, reason, fix });

/** Check settings text. `where` names the copy ("here" or a branch). Returns { config, raw, results }. */
export function settingsFromText(text, { area = 'settings', where = CONFIG_FILE } = {}) {
  let config;
  try {
    config = parseConfigText(text, where);
  } catch (e) {
    return { config: null, raw: null, results: [result(area, FAIL, e.message, `fix ${CONFIG_FILE}; the settings reference is in docs/config.md`)] };
  }
  const raw = JSON.parse(text);
  const out = [result(area, OK, `${where} is valid: mode ${config.mode}, guarding ${config.baseBranches.join(', ')}`)];
  if (config.mode === 'off') out.push(result(area, FAIL, `mode is "off" in ${where}, so the check passes every pull request`, 'set "mode" to "enforce" (or "warn" to try it first)'));
  if (config.mode === 'warn') out.push(result(area, WARN, `mode is "warn" in ${where}, so the check reports problems but never blocks a merge`, 'set "mode" to "enforce" when you are ready'));
  if (!config.gates.length) out.push(result(area === 'settings' ? 'gates' : area, WARN, `no gates are set in ${where}, so reviews have no build or test evidence`, `add your build and test commands to "gates" in ${CONFIG_FILE}`));
  return { config, raw, results: out };
}

/** The settings in this checkout, read and checked. Returns { config, raw, results }. config is null when unusable. */
export function checkSettings(root) {
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) {
    return { config: null, raw: null, results: [result('settings', FAIL, `${CONFIG_FILE} is missing, so Sureship has no settings here`, 'run `sureship init`')] };
  }
  return settingsFromText(readFileSync(file, 'utf8'));
}

const noKeys = (area, where) =>
  result(area, FAIL, `reviewers.keys is empty in ${where}, so no review can count and every pull request is blocked`, 'run `sureship keys new` on the machine that runs reviews, then commit and merge the settings');

/** The reviewer keys in the settings and the signing key on this machine. */
export function checkKeys(config, env = process.env) {
  const out = [];
  if (!config.reviewers.keys.length) {
    out.push(noKeys('reviewer keys', CONFIG_FILE));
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
  if (!config.reviewers.keys.length) return out; // the empty list is the one problem
  if (!config.reviewers.keys.some((k) => k.keyId === key.keyId)) {
    out.push(result('signing key', FAIL, `the signing key here (${key.keyId}, from ${key.source}) is not in reviewers.keys, so the check would ignore its reviews`, `add it to reviewers.keys (its public key is shown by \`sureship keys show\`), then commit and merge the settings`));
    return out;
  }
  const keyPath = key.source === 'SURESHIP_SIGNING_KEY' ? null : resolve(key.source);
  if (keyPath && existsSync(keyPath) && process.platform !== 'win32') {
    const mode = statSync(keyPath).mode & 0o777;
    if (mode & 0o077) {
      out.push(result('signing key', FAIL, `${keyPath} can be read by other users on this machine (mode ${mode.toString(8)}), and anyone with it can sign a passing review`, `run \`chmod 600 ${keyPath}\``));
      return out;
    }
  }
  out.push(result('signing key', OK, `signing key ${key.keyId} from ${key.source} is in reviewers.keys`));
  return out;
}

/** True when the workflow runs on this event, written as a key under `on:` or in an `on: [a, b]` list. */
function trigger(body, event) {
  return (
    new RegExp(`^\\s*['"]?${event}['"]?\\s*:`, 'm').test(body) || // a key under on:
    new RegExp(`^\\s*-\\s*['"]?${event}['"]?\\s*$`, 'm').test(body) || // an item in a block list
    new RegExp(`^\\s*['"]?on['"]?\\s*:.*\\b${event}\\b`, 'm').test(body) // on: [a, b] or on: event
  );
}

const USES_ACTION = /^\s*-?\s*['"]?uses['"]?\s*:\s*['"]?agenticmind-sh\/sureship@/im;

/** The workflow that publishes the check. Text is the workflow file, or null when missing. */
export function checkWorkflow(text, file = WORKFLOW_FILE, area = 'workflow') {
  if (text === null) {
    return [result(area, FAIL, `${file} is missing, so nothing publishes the ${CHECK_CONTEXT} check`, 'run `sureship init`; it adds the workflow and keeps your other files')];
  }
  const out = [];
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
  const body = lines.join('\n');
  if (!USES_ACTION.test(body)) {
    out.push(result(area, FAIL, `${file} doesn't run the Sureship action, so nothing publishes the ${CHECK_CONTEXT} check`, 'restore the step `uses: agenticmind-sh/sureship@v0.1`, or run `sureship init --force` to rewrite the file'));
  }
  if (!trigger(body, 'pull_request_target')) {
    out.push(result(area, FAIL, `${file} doesn't run on pull_request_target, so it can't post the check on pull requests from forks and reads settings from the pull request`, 'trigger it on `pull_request_target`, as `sureship init` writes it'));
  }
  if (!/\bstatuses['"]?\s*:\s*['"]?write\b/.test(body) && !/^\s*permissions\s*:\s*['"]?write-all\b/m.test(body)) {
    out.push(result(area, FAIL, `${file} doesn't grant "statuses: write", so the check can't be posted`, 'add `statuses: write` under `permissions:`'));
  }
  const checkout = /uses['"]?\s*:\s*['"]?actions\/checkout@/i.test(body);
  const headRef = /^\s*['"]?ref['"]?\s*:.*(pull_request\.head|refs\/pull\/|head[._]sha|head[._]ref|merge_commit_sha)/im.test(body);
  if ((checkout && headRef) || /\bgh\s+pr\s+checkout\b/i.test(body) || /\bgit\s+fetch\b[^\n]*\bpull\//i.test(body)) {
    out.push(result(area, FAIL, `${file} checks out the pull request's code in a pull_request_target workflow, which can run it with write access`, 'remove the checkout step: the Sureship action needs no checkout'));
  } else if (checkout) {
    out.push(result(area, WARN, `${file} checks out code, which the Sureship action doesn't need, and a later change to its ref could run a pull request's code with write access`, 'remove the checkout step'));
  }
  if (!trigger(body, 'issue_comment')) {
    out.push(result(area, WARN, `${file} doesn't run on issue_comment, so a new review doesn't update the check until the next push`, 'add the `issue_comment` trigger, as `sureship init` writes it'));
  }
  if (!out.some((r) => r.status === FAIL)) out.unshift(result(area, OK, `${file} publishes the ${CHECK_CONTEXT} check`));
  return out;
}

/** The workflow file that runs the Sureship action: sureship.yml, or another in the folder. */
export function findWorkflow(root) {
  const dir = join(root, '.github/workflows');
  const own = existsSync(join(root, WORKFLOW_FILE)) ? { file: WORKFLOW_FILE, text: readFileSync(join(root, WORKFLOW_FILE), 'utf8') } : null;
  if (own && USES_ACTION.test(own.text)) return own;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort()) {
      const text = readFileSync(join(dir, name), 'utf8');
      if (USES_ACTION.test(text)) return { file: `.github/workflows/${name}`, text };
    }
  }
  return own ?? { file: WORKFLOW_FILE, text: null }; // sureship.yml without the action is reported as such
}

/** The same search on a branch on GitHub. */
async function findWorkflowOn(gh, branch, file) {
  const text = await gh.getFile(file, branch);
  if (text !== null && USES_ACTION.test(text)) return { file, text };
  for (const entry of (await gh.listDir('.github/workflows', branch)) ?? []) {
    if (entry.type !== 'file' || !/\.ya?ml$/.test(entry.name) || entry.path === file) continue;
    const other = await gh.getFile(entry.path, branch);
    if (other !== null && USES_ACTION.test(other)) return { file: entry.path, text: other };
  }
  return { file, text };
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

/** What waits on the house rules: the settings' path when it has an idea stage, and work items that do. */
function ideaWork(root, config) {
  const out = [];
  if (config?.path && PATHS[config.path]?.includes('idea')) out.push(`new work on the ${config.path} path`);
  const items = listWork(root, { onError: () => {} }).filter((w) => PATHS[w.path].includes('idea'));
  if (items.length) out.push(`work item${items.length === 1 ? '' : 's'} ${items.slice(0, 3).map((w) => `"${w.slug}"`).join(', ')}${items.length > 3 ? ` and ${items.length - 3} more` : ''}`);
  return out;
}

/** Whether the house rules are filled in and confirmed. Only new work (idea) waits for them, so this only warns. */
export function checkHouseRules(root, config) {
  let file = DEFAULT_RULES_FILE;
  try {
    file = insideProject(config?.rules || DEFAULT_RULES_FILE);
  } catch {
    return [result('house rules', WARN, `the rules file "${config.rules}" is not inside the project`, 'set "rules" in the settings to a file inside the project')];
  }
  let text = null;
  try {
    text = readPlainText(root, file);
  } catch (e) {
    return [result('house rules', WARN, e.message, `make ${file} a plain file inside the project`)];
  }
  const r = checkRules(text, { file });
  if (r.ok) return [result('house rules', OK, `${file} is filled in and confirmed by ${r.parsed.confirmation.by} on ${r.parsed.confirmation.date}`)];
  const n = r.problems.length;
  const fix = 'run `sureship rules check`, fill in what it lists, then a person runs `sureship rules confirm`';
  const what = `${file}: ${r.problems[0]}${n > 1 ? ` (and ${n - 1} more)` : ''}`;
  // only work that starts at the idea stage needs them; reviews never do
  const waiting = ideaWork(root, config);
  if (!waiting.length) return [result('house rules', SKIP, `${what}. Reviews don't need them; the idea stage will`, fix)];
  return [result('house rules', WARN, `${what}. ${waiting.join(', ')} can't start the idea stage until they are confirmed`, fix)];
}

/** Whether Cloudflare's security-audit skill is where review looks for it, as review.securityAudit needs. */
export function checkSecurityAudit(root, config, env = process.env, home) {
  const mode = config?.review?.securityAudit || 'off';
  if (mode === 'off') return [result('security audit', SKIP, 'review.securityAudit is off, so reviews run no security audit with Cloudflare\'s skill')];
  const skill = findSkill({ env, home });
  if (skill.installed) return [result('security audit', OK, `Cloudflare's security-audit skill is installed at ${skill.dir} (review.securityAudit: ${mode})`)];
  const where = `not found in ${skill.looked.join(', ')}`;
  if (mode === 'require') return [result('security audit', FAIL, `review.securityAudit is require, but Cloudflare's security-audit skill is ${where}, so no review can pass`, INSTALL_HINT)];
  return [result('security audit', WARN, `Cloudflare's security-audit skill is ${where}, so reviews run without a security audit (review.securityAudit: advise)`, INSTALL_HINT)];
}

/**
 * With the author's sign-off on, the check has to run again when a review is edited: taking the
 * line out is the only way to take a sign-off back.
 */
export function checkReviewEdits(text, file) {
  const m = /^[ \t]*pull_request_review[ \t]*:[ \t]*\r?\n[ \t]+types[ \t]*:[ \t]*\[([^\]\n]*)\]/m.exec(text);
  if (!m || /(^|[\s,'"])edited([\s,'"]|$)/.test(m[1])) return [];
  return [result('author sign-off', WARN, `${file} doesn't run the check when a review is edited, so taking a Sureship-Owner-Signoff line out of a review leaves the status green until the next push`, `add "edited" to the pull_request_review types in ${file}`)];
}

const REQUIRED = `whether ${CHECK_CONTEXT} is required on GitHub`;
const unverified = (r, what = REQUIRED) => ({ ...r, unverified: what });

/** The settings and workflow on each guarded branch, and whether the check is required there. */
export async function checkGitHub(gh, config, raw, workflowFile = WORKFLOW_FILE, localWorkflow = null) {
  const out = [];
  let repo;
  try {
    repo = await gh.repoInfo();
  } catch (e) {
    return [unverified(result('github', WARN, `${gh.repo} could not be read on GitHub, so the required check was not verified: ${e.message}`, 'run doctor again with a token that can read the repository'))];
  }
  if (!repo) {
    return [unverified(result('github', WARN, `${gh.repo} isn't visible with this token (it may be private, or origin may point somewhere else), so the required check was not verified`, 'run doctor again with a token that can read the repository, or set GITHUB_REPOSITORY=owner/name'))];
  }
  // the author's own sign-off is for a repo one person owns: with more writers, any of them
  // could have written the line, so say so (GitHub doesn't show who last edited a review's text)
  if (config.risk.authorSignoff === true && typeof gh.writers === 'function') {
    try {
      const writers = await gh.writers();
      if (!writers.length) {
        out.push(result('author sign-off', WARN, `risk.authorSignoff is on, and GitHub listed nobody who can write to ${gh.repo}, so who could sign off wasn't checked`, 'check Settings > Collaborators: leave risk.authorSignoff off when more than one person can write'));
      } else if (writers.length > 1) {
        const names = writers.slice(0, 5).join(', ') + (writers.length > 5 ? ` and ${writers.length - 5} more` : '');
        out.push(result('author sign-off', WARN, `risk.authorSignoff is on, but ${writers.length} people can write to ${gh.repo} (${names}), so a pull request's author can sign off a sensitive change without any of them checking it`, `turn risk.authorSignoff off in ${CONFIG_FILE} and have a teammate approve sensitive changes`));
      } else {
        out.push(result('author sign-off', OK, `risk.authorSignoff is on, and only ${writers[0] || 'one person'} can write to ${gh.repo} (GitHub Apps and workflows that can write aren't in that list)`));
      }
    } catch (e) {
      out.push(result('author sign-off', WARN, `risk.authorSignoff is on, and who can write to ${gh.repo} couldn't be read: ${e.message}`, 'check Settings > Collaborators: leave risk.authorSignoff off when more than one person can write'));
    }
  }
  for (const branch of config.baseBranches) {
    const area = `branch ${branch}`;
    let req;
    try {
      req = await gh.requiredChecks(branch);
    } catch (e) {
      out.push(unverified(result(area, WARN, `GitHub's branch rules for ${branch} could not be read, so the required check was not verified: ${e.message}`, `check Settings > Branches and Settings > Rules on GitHub for the ${CHECK_CONTEXT} check`)));
      continue;
    }
    if (!req.exists) {
      out.push(result(area, FAIL, `${branch} is in baseBranches but doesn't exist in ${gh.repo} on GitHub`, `fix "baseBranches" in ${CONFIG_FILE}`));
      continue;
    }
    if (req.contexts.includes(CHECK_CONTEXT)) {
      out.push(result(area, OK, `${CHECK_CONTEXT} is a required check on ${branch}`));
      if (req.adminsExempt?.includes(CHECK_CONTEXT)) out.push(result(area, WARN, `branch protection on ${branch} doesn't apply the check to admins, so an admin can merge without a clean review`, `in Settings > Branches, turn on "Do not allow bypassing the above settings" for ${branch}`));
    } else if (req.planLimited) {
      out.push(result(area, FAIL, `${gh.repo} is a private repository on a GitHub plan without branch protection or rulesets, so ${CHECK_CONTEXT} can't be a required check on ${branch} and GitHub won't stop a merge without a clean review. Only \`sureship merge\` checks the verdict`, `make the repository public, or move its owner to a paid GitHub plan (Pro, Team or Enterprise), then require the "${CHECK_CONTEXT}" status check on ${branch}. Until then, merge only with \`sureship merge\``));
    } else if (req.rulesError) {
      out.push(unverified(result(area, WARN, `${CHECK_CONTEXT} isn't required by branch protection on ${branch}, and its rulesets could not be read, so it was not verified: ${req.rulesError}`, `check Settings > Rules on GitHub for the ${CHECK_CONTEXT} check on ${branch}`)));
    } else {
      out.push(result(area, FAIL, `${CHECK_CONTEXT} is not a required check on ${branch}, so a pull request can merge without a clean review`, `in GitHub, Settings > Branches (or Settings > Rules), require the "${CHECK_CONTEXT}" status check on ${branch}. A repository admin has to do this`));
    }
    // the check runs with the base branch's settings and workflow, so check those copies too
    try {
      const baseText = await gh.getFile(CONFIG_FILE, branch);
      if (baseText === null) {
        out.push(result(area, FAIL, `${CONFIG_FILE} isn't on ${branch}, and the check reads the settings from there, so it has none`, `commit the settings and merge them into ${branch}`));
      } else {
        let same = false;
        try {
          same = isDeepStrictEqual(JSON.parse(baseText), raw);
        } catch {
          same = false;
        }
        // the same settings were checked above; a different copy is checked on its own
        if (!same) {
          const base = settingsFromText(baseText, { area, where: `${CONFIG_FILE} on ${branch}` });
          out.push(...base.results.filter((r) => r.status !== OK));
          if (base.config && !base.config.baseBranches.includes(branch)) out.push(result(area, FAIL, `${CONFIG_FILE} on ${branch} doesn't list ${branch} in baseBranches, and the check goes by that copy, so it passes every pull request into ${branch}`, `add "${branch}" to "baseBranches" in ${CONFIG_FILE} and merge it into ${branch}`));
          if (base.config && !base.config.reviewers.keys.length) out.push(noKeys(area, `${CONFIG_FILE} on ${branch}`));
          if (base.config) out.push(result(area, WARN, `${CONFIG_FILE} here differs from the one on ${branch}, and the check goes by ${branch}'s`, `merge your changes to the settings into ${branch}, or pull ${branch} if it is newer`));
        }
      }
      const wf = await findWorkflowOn(gh, branch, workflowFile);
      if (wf.text === null) out.push(result(area, FAIL, `no workflow on ${branch} runs the Sureship action, and GitHub runs pull_request_target workflows from there, so nothing posts the check`, `commit ${workflowFile} and merge it into ${branch}`));
      else if (wf.text !== localWorkflow) out.push(...checkWorkflow(wf.text, `${wf.file} on ${branch}`, area).filter((r) => r.status !== OK));
    } catch (e) {
      out.push(unverified(result(area, WARN, `the files on ${branch} could not be read: ${e.message}`, 'run doctor again with a token that can read the repository'), `the settings and workflow on ${branch}`));
    }
  }
  return out;
}

export async function runDoctor({ root, gh = null, ghError = null, env = process.env, home }) {
  const s = checkSettings(root);
  const results = [...s.results];
  const wf = findWorkflow(root);
  results.push(...checkWorkflow(wf.text, wf.file));
  if (s.config) results.push(...checkKeys(s.config, env));
  results.push(...checkIgnore(root));
  results.push(...checkLessons(root));
  if (s.config) results.push(...checkHouseRules(root, s.config));
  if (s.config) results.push(...checkSecurityAudit(root, s.config, env, home));
  if (s.config?.risk.authorSignoff === true && wf.text) results.push(...checkReviewEdits(wf.text, wf.file));
  if (!s.config) results.push(unverified(result('github', SKIP, 'GitHub was not checked, because the settings could not be read')));
  else if (!gh) results.push(unverified(result('github', SKIP, `GitHub was not checked: ${ghError || 'no access'}`, `run doctor again with GitHub access to check that ${CHECK_CONTEXT} is required`)));
  else results.push(...(await checkGitHub(gh, s.config, s.raw, wf.file, wf.text)));
  return results;
}

const LABEL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };

export function renderDoctor(results) {
  const fails = results.filter((r) => r.status === FAIL).length;
  const warns = results.filter((r) => r.status === WARN).length;
  const open = results.some((r) => r.unverified);
  const counts = `${fails} problem${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}`;
  let head;
  const what = [...new Set(results.filter((r) => r.unverified).map((r) => r.unverified))];
  if (open) head = `sureship doctor: ${counts}. Not verified: ${what.join('; ')}`;
  else if (fails || warns) head = `sureship doctor: ${counts}`;
  else head = 'sureship doctor: everything is set up';
  const lines = [head];
  for (const r of results) {
    lines.push(`  ${LABEL[r.status]}  ${r.area}: ${r.reason}`);
    if (r.fix && r.status !== OK) lines.push(`        fix: ${r.fix}`);
  }
  return lines.join('\n');
}
