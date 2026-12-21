// GitHub through its REST API only. GraphQL is refused in some cloud agent sessions, and
// REST is all Sureship needs: pull requests, files, comments, reviews, checks, statuses
// and the merge call.

import { execFileSync } from 'node:child_process';
import { hasAcceptance } from './security.js';
import { hasSignoff, hasContinue } from './program.js';
import { hasOwnerSignoff } from './gate.js';

import { proxyHint } from './proxy.js';

export class GitHubError extends Error {
  constructor(method, path, status, message) {
    super(`GitHub ${method} ${path} failed (${status}): ${message}`);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export function resolveToken(env = process.env) {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  if (env.GH_TOKEN) return env.GH_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** owner/name from GITHUB_REPOSITORY, or from the origin remote's URL. */
export function resolveRepo(env = process.env, cwd = process.cwd()) {
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return parseRepoUrl(url);
  } catch {
    return null;
  }
}

export function parseRepoUrl(url) {
  const m = String(url).match(/github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export class GitHub {
  constructor({ token, repo, apiUrl = 'https://api.github.com', fetch: fetchImpl = globalThis.fetch } = {}) {
    if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`a repository is required as owner/name (got "${repo}")`);
    this.token = token;
    this.repo = repo;
    this.apiUrl = apiUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async request(method, path, body, { accept = 'application/vnd.github+json', raw = false, allow404 = false } = {}) {
    const url = path.startsWith('http') ? path : `${this.apiUrl}${path}`;
    const headers = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'sureship' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await this.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch (e) {
        // a network failure, not an answer from GitHub: behind a proxy fetch doesn't use, say so
        const hint = proxyHint();
        if (!hint) throw e;
        throw new Error(`GitHub ${method} ${path} failed: ${e.cause?.message || e.message}. ${hint}`, { cause: e });
      }
      if (res.status < 500) break; // retry once on a server error, never on a 4xx
    }
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      let msg = '';
      try {
        const j = await res.json();
        msg = j.message || JSON.stringify(j);
      } catch {
        msg = res.statusText || '';
      }
      throw new GitHubError(method, path, res.status, msg);
    }
    if (res.status === 204) return null;
    return raw ? res.text() : res.json();
  }

  r(path) {
    return `/repos/${this.repo}${path}`;
  }

  /** Read every page of a list endpoint. `key` picks the list out of an object response. */
  async paginate(path, key, maxPages = 30) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page++) {
      const data = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      const list = key ? data[key] : data;
      out.push(...list);
      if (list.length < 100) break;
    }
    return out;
  }

  /** The logins of everyone who can write to the repository (write, maintain or admin). */
  async writers() {
    const list = await this.paginate(this.r('/collaborators?affiliation=all'), null, 10);
    const p = (u) => u.permissions || {};
    return list.filter((u) => u.login && (p(u).admin || p(u).maintain || p(u).push)).map((u) => u.login);
  }

  async getPR(number) {
    const p = await this.request('GET', this.r(`/pulls/${number}`));
    return normalizePR(p);
  }

  async listFiles(number) {
    const files = await this.paginate(this.r(`/pulls/${number}/files`));
    const names = new Set();
    for (const f of files) {
      names.add(f.filename);
      if (f.previous_filename) names.add(f.previous_filename);
    }
    // how many entries GitHub listed, renames counted once, to compare with changed_files
    return Object.defineProperty([...names], 'listed', { value: files.length });
  }

  /** A pull request's changed files with their diff, as [{ file, status, patch }]; patch is null where GitHub leaves it out. */
  async listPatches(number) {
    const files = await this.paginate(this.r(`/pulls/${number}/files`));
    return files.map((f) => ({ file: f.filename, status: f.status, changes: typeof f.changes === 'number' ? f.changes : null, patch: typeof f.patch === 'string' ? f.patch : null }));
  }

  listComments(number) {
    return this.paginate(this.r(`/issues/${number}/comments`));
  }

  async listReviews(number) {
    const reviews = await this.paginate(this.r(`/pulls/${number}/reviews`));
    return reviews.map((r) => ({ login: r.user?.login, userType: r.user?.type, state: r.state, commitId: r.commit_id, submittedAt: r.submitted_at || null, body: r.body || '' }));
  }

  /** admin, maintain, write, triage, read or none. */
  async permission(login) {
    const p = await this.request('GET', this.r(`/collaborators/${encodeURIComponent(login)}/permission`), undefined, { allow404: true });
    if (!p) return 'none';
    // `permission` is admin, write, read or none, also for a custom role (its base); role_name
    // is the role's own name
    return p.permission || p.role_name || 'none';
  }

  /** A file's text at a ref, or null when it doesn't exist. */
  getFile(path, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    return this.request('GET', this.r(`/contents/${path.split('/').map(encodeURIComponent).join('/')}${q}`), undefined, {
      accept: 'application/vnd.github.raw+json',
      raw: true,
      allow404: true,
    });
  }

  /** Every path in a commit's tree: { paths, truncated }. One call, however many files. */
  async listTree(ref) {
    const t = await this.request('GET', this.r(`/git/trees/${encodeURIComponent(ref)}?recursive=1`), undefined, { allow404: true });
    if (!t) return { paths: [], truncated: false };
    // files, and submodules (a commit entry), which a spec's task may name
    const entries = (t.tree || []).filter((e) => e.type === 'blob' || e.type === 'commit');
    // shas: each file's git blob, for a check that a recorded file is the one at the commit
    return { paths: entries.map((e) => e.path), shas: Object.fromEntries(entries.map((e) => [e.path, e.sha])), truncated: Boolean(t.truncated) };
  }

  /**
   * How `head` stands against `base`: { status (ahead, behind, identical, diverged), files },
   * or null when either is unknown. GitHub lists at most 300 files.
   */
  async changedBetween(base, head) {
    const c = await this.request('GET', this.r(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`), undefined, { allow404: true });
    if (!c) return null;
    // commits: oldest first, as GitHub lists them (at most 250)
    return { status: c.status, files: (c.files || []).map((f) => f.filename), commits: (c.commits || []).map((x) => x.sha) };
  }

  /** The entries of a folder at a ref, as [{ path, type (file, dir, ...), sha }], or null when it isn't there. */
  async listDir(path, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const list = await this.request('GET', this.r(`/contents/${path.split('/').map(encodeURIComponent).join('/')}${q}`), undefined, { allow404: true });
    if (!list) return null;
    if (!Array.isArray(list)) return [];
    return list.map((e) => ({ path: e.path, type: e.type, sha: e.sha }));
  }

  /** The commit where `head` left `base`, or null when GitHub can't say. */
  async mergeBase(base, head) {
    const c = await this.request('GET', this.r(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`), undefined, { allow404: true });
    return c?.merge_base_commit?.sha || null;
  }

  /** Every open pull request, drafts included, newest first. */
  async listOpenPulls() {
    const list = await this.paginate(this.r('/pulls?state=open&sort=created&direction=desc'));
    return list.map(normalizePR);
  }

  /** The open pull request from `branch` in this repository, or null. */
  async findOpenPull(branch) {
    const owner = this.repo.split('/')[0];
    const list = await this.request('GET', this.r(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`));
    return list?.length ? normalizePR(list[0]) : null;
  }

  /** Every pull request from `branch` in this repository, open, closed or merged, newest first. */
  async findPulls(branch) {
    const owner = this.repo.split('/')[0];
    const list = await this.paginate(this.r(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`), null, 10);
    return (list || []).map((p) => ({ ...normalizePR(p), merged: Boolean(p.merged_at) }));
  }

  /** Replace a pull request's body. */
  async updatePullBody(number, body) {
    return normalizePR(await this.request('PATCH', this.r(`/pulls/${number}`), { body }));
  }

  /** Open a pull request from `head` into `base`. */
  async createPull({ title, head, base, body, draft = false }) {
    return normalizePR(await this.request('POST', this.r('/pulls'), { title, head, base, body, draft }));
  }

  /** The pull requests GitHub ties to a commit (for a rebase merge, the one it came from). */
  async commitPulls(sha) {
    const list = await this.request('GET', this.r(`/commits/${sha}/pulls?per_page=100`), undefined, { allow404: true });
    return (list || []).map((p) => ({ ...normalizePR(p), mergedAt: p.merged_at || null }));
  }

  /** A commit as { sha, parents: [sha], message }, or null when the repo has no such commit. */
  async getCommit(ref) {
    let c;
    try {
      c = await this.request('GET', this.r(`/commits/${ref.split('/').map(encodeURIComponent).join('/')}`), undefined, { allow404: true });
    } catch (e) {
      if (e.status === 422) return null; // not a commit GitHub can resolve
      throw e;
    }
    if (!c?.sha) return null;
    return { sha: c.sha, parents: (c.parents || []).map((p) => p.sha), message: c.commit?.message || '', authorDate: c.commit?.author?.date || null };
  }

  /**
   * The merged pull request into `base` whose merge commit is `sha`, from the latest closed
   * pull requests (the commit lookup only covers the default branch).
   * Returns { pr, searched, limitHit }.
   */
  async findMergedPull(base, sha, maxPages = 3) {
    let searched = 0;
    for (let page = 1; page <= maxPages; page++) {
      const list = await this.request('GET', this.r(`/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`));
      searched += list.length;
      const hit = list.find((p) => p.merged_at && p.merge_commit_sha === sha);
      if (hit) return { pr: normalizePR(hit), searched, limitHit: false };
      if (list.length < 100) return { pr: null, searched, limitHit: false };
    }
    return { pr: null, searched, limitHit: true };
  }

  /**
   * The commits reachable from `head` but not from `base`, as { total, commits: [{ sha, parents }] },
   * or null when either is unknown. Only the first 100 are listed.
   */
  async commitsBetween(base, head) {
    const c = await this.request('GET', this.r(`/compare/${base}...${head}?per_page=100`), undefined, { allow404: true });
    if (!c) return null;
    return { total: c.total_commits ?? c.ahead_by ?? 0, commits: (c.commits || []).map((x) => ({ sha: x.sha, parents: (x.parents || []).map((p) => p.sha) })) };
  }

  /** A pull request's own commits, oldest first, as [{ sha, message, authorDate, parents }] (GitHub lists at most 250). */
  async pullCommits(number) {
    const list = await this.paginate(this.r(`/pulls/${number}/commits`), undefined, 3);
    return list.map((c) => ({ sha: c.sha, message: c.commit?.message || '', authorDate: c.commit?.author?.date || null, parents: (c.parents || []).map((p) => p.sha) }));
  }

  /** Whether a commit is on a branch: true, false, or null when the branch doesn't exist. */
  async onBranch(branch, sha) {
    const c = await this.request('GET', this.r(`/compare/${branch.split('/').map(encodeURIComponent).join('/')}...${sha}?per_page=1`), undefined, { allow404: true });
    if (!c) return null;
    return c.status === 'identical' || c.status === 'behind';
  }

  /** A pull request's label history, oldest first, as [{ event, label, createdAt }]. */
  async labelEvents(number) {
    const events = await this.paginate(this.r(`/issues/${number}/events`));
    return events
      .filter((e) => e.event === 'labeled' || e.event === 'unlabeled')
      .map((e) => ({ event: e.event, label: e.label?.name, createdAt: e.created_at }));
  }

  /** The entries of a folder at a ref, as [{ name, path, type }], or null when it doesn't exist. */
  async listDir(path, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const list = await this.request('GET', this.r(`/contents/${path.split('/').map(encodeURIComponent).join('/')}${q}`), undefined, { allow404: true });
    return Array.isArray(list) ? list.map((e) => ({ name: e.name, path: e.path, type: e.type })) : null;
  }

  /** Every check run and commit status on a commit, as [{ name, kind, state }]. */
  async listChecks(sha) {
    const runs = await this.paginate(this.r(`/commits/${sha}/check-runs`), 'check_runs');
    const combined = await this.request('GET', this.r(`/commits/${sha}/status`));
    const out = [];
    for (const run of runs) {
      out.push({ name: run.name, kind: 'check', state: run.status === 'completed' ? run.conclusion || 'neutral' : 'pending' });
    }
    // statuses come newest first; keep the newest per context
    const seen = new Set();
    for (const s of combined.statuses || []) {
      if (seen.has(s.context)) continue;
      seen.add(s.context);
      out.push({ name: s.context, kind: 'status', state: s.state });
    }
    return out;
  }

  createStatus(sha, { state, context, description, targetUrl }) {
    return this.request('POST', this.r(`/statuses/${sha}`), {
      state,
      context,
      description,
      ...(targetUrl ? { target_url: targetUrl } : {}),
    });
  }

  createComment(number, body) {
    return this.request('POST', this.r(`/issues/${number}/comments`), { body });
  }

  updateComment(id, body) {
    return this.request('PATCH', this.r(`/issues/comments/${id}`), { body });
  }

  merge(number, { sha, method, title, message }) {
    return this.request('PUT', this.r(`/pulls/${number}/merge`), {
      sha,
      merge_method: method,
      ...(title ? { commit_title: title } : {}),
      ...(message ? { commit_message: message } : {}),
    });
  }

  me() {
    return this.request('GET', '/user');
  }

  /** The repository, or null when this token can't see it. */
  repoInfo() {
    return this.request('GET', this.r(''), undefined, { allow404: true });
  }

  /**
   * The status checks a branch requires, from classic branch protection and from rulesets.
   * Both are readable with read access. Classic checks count only when enforced; with
   * enforcement "non_admins", admins can merge around them. Returns
   * { exists, contexts, adminsExempt: [contexts], rulesError }.
   */
  async requiredChecks(branch) {
    const b = encodeURIComponent(branch);
    const info = await this.request('GET', this.r(`/branches/${b}`), undefined, { allow404: true });
    if (!info) return { exists: false, contexts: [], adminsExempt: [], rulesError: null };
    const contexts = new Set();
    const adminsExempt = new Set();
    const rsc = info.protection?.required_status_checks;
    const level = rsc?.enforcement_level || (info.protected ? 'everyone' : 'off');
    if (info.protected && level !== 'off') {
      const classic = [...(rsc?.contexts || []), ...(rsc?.checks || []).map((c) => c?.context).filter(Boolean)];
      for (const c of classic) {
        contexts.add(c);
        if (level === 'non_admins') adminsExempt.add(c);
      }
    }
    let rulesError = null;
    try {
      const rules = await this.paginate(this.r(`/rules/branches/${b}`));
      for (const r of rules) {
        if (r.type !== 'required_status_checks') continue;
        // a ruleset's bypass list isn't visible here, so it doesn't clear what classic protection exempts
        for (const c of r.parameters?.required_status_checks || []) if (c?.context) contexts.add(c.context);
      }
    } catch (e) {
      // no rulesets on this GitHub (an older GitHub Enterprise Server): nothing more is required
      if (e.status !== 404) rulesError = e.message; // otherwise keep what classic protection showed
      // a private repository on GitHub's free plan: branch protection and rulesets don't exist
      // there at all, so nothing can be required (GitHub says "Upgrade to GitHub Pro or make
      // this repository public")
      if (e.status === 403 && /upgrade to github pro|make this repository public/i.test(e.message || '')) {
        return { exists: true, contexts: [...contexts], adminsExempt: [...adminsExempt], rulesError, planLimited: true };
      }
    }
    return { exists: true, contexts: [...contexts], adminsExempt: [...adminsExempt], rulesError };
  }
}

export function normalizePR(p) {
  return {
    number: p.number,
    title: p.title,
    body: p.body || '',
    state: p.state,
    draft: Boolean(p.draft),
    merged: Boolean(p.merged),
    mergedAt: p.merged_at || null,
    commits: typeof p.commits === 'number' ? p.commits : null,
    changedFiles: typeof p.changed_files === 'number' ? p.changed_files : null,
    mergeCommitSha: p.merge_commit_sha || null,
    mergeable: p.mergeable, // true, false or null while GitHub is still computing it
    mergeableState: p.mergeable_state || 'unknown',
    baseRef: p.base?.ref,
    headRef: p.head?.ref,
    headSha: p.head?.sha,
    headRepo: p.head?.repo?.full_name || null,
    author: p.user?.login,
    createdAt: p.created_at ?? null,
    labels: (p.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    url: p.html_url,
  };
}

const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);

/**
 * The reviews, each approval marked with whether its author can write to the repository
 * (`writer`): only a teammate's approval signs off a sensitive path or a change to the plan.
 */
export async function withWriters(gh, reviews) {
  const roles = new Map();
  const out = [];
  for (const r of reviews) {
    // an approval signs off; an acceptance of a security finding counts only from a teammate too
    // so do a sign-off of an exit gate and a line that lifts the cap on review rounds (src/program.js)
    if ((r.state !== 'APPROVED' && !hasAcceptance(r) && !hasSignoff(r) && !hasContinue(r) && !hasOwnerSignoff(r)) || !r.login) {
      out.push(r);
      continue;
    }
    if (!roles.has(r.login)) roles.set(r.login, await gh.permission(r.login).then((p) => ({ p }), (e) => ({ p: 'none', error: e.message })));
    const { p, error } = roles.get(r.login);
    out.push({ ...r, writer: WRITE_ROLES.has(p), role: p, ...(error ? { writerError: error } : {}) });
  }
  return out;
}

/** Everything the merge gate needs, read from GitHub in one place. */
/**
 * The review rounds of a program phase across its pull requests: this one and every earlier one
 * from the same branch that was closed without a merge, so closing a pull request and opening
 * another doesn't start the count again. Returns { prs, verdicts, reviews }; reviews carry
 * whether their author can write to the repo.
 */
export async function phaseRounds(gh, config, pr, { comments, reviews, before = null }) {
  const { findVerdicts } = await import('./verdict.js');
  const prs = [pr.number];
  const allComments = [...comments];
  // a line counts only from someone who wrote none of the phase's pull requests
  const authors = new Set([pr.author].filter(Boolean));
  const allReviews = reviews.map((r) => ({ ...r, prAuthors: authors }));
  const until = (t) => before == null || Date.parse(t || '') <= before;
  try {
    const earlier = gh.findPulls ? (await gh.findPulls(pr.headRef)).filter((p) => p.number !== pr.number && !p.merged && p.state === 'closed' && (before == null || !p.createdAt || Date.parse(p.createdAt) <= before)) : [];
    for (const p of earlier) {
      prs.push(p.number);
      if (p.author) authors.add(p.author);
      const [c, r] = await Promise.all([gh.listComments(p.number), gh.listReviews(p.number)]);
      allComments.push(...c.filter((x) => until(x.updated_at || x.created_at)));
      allReviews.push(...(await withWriters(gh, r.filter((x) => x.submittedAt && until(x.submittedAt)))).map((x) => ({ ...x, prAuthors: authors })));
    }
  } catch (e) {
    return { prs, comments: [], verdicts: [], reviews: allReviews, problem: `couldn't read the earlier pull requests of this phase to count its review rounds: ${e.message}` };
  }
  return { prs, comments: allComments, verdicts: findVerdicts(allComments, { repo: gh.repo, keys: config.reviewers.keys }).verdicts, reviews: allReviews };
}

export async function gatherFacts(gh, config, number, pr) {
  pr ||= await gh.getPR(number);
  const [files, comments, listed] = await Promise.all([gh.listFiles(number), gh.listComments(number), gh.listReviews(number)]);
  const reviews = await withWriters(gh, listed);
  const { findVerdict, findVerdicts } = await import('./verdict.js');
  const { verdict, comment, ignored, rejected } = findVerdict(comments, { repo: gh.repo, keys: config.reviewers.keys });
  const { verdicts } = findVerdicts(comments, { repo: gh.repo, keys: config.reviewers.keys });
  const { driftOfPull } = await import('./drift.js');
  let drift;
  try {
    drift = await driftOfPull(gh, pr, files, { findBase: true, tip: pr.baseRef });
  } catch (e) {
    drift = { spec: null, findings: [], problems: [`couldn't read the spec this pull request is built from: ${e.message}`], signoff: [], notes: [] };
  }
  const rounds = drift?.spec?.phase ? await phaseRounds(gh, config, pr, { comments, reviews }) : null;
  const polish = await polishFacts(gh, config, pr, files);
  return { pr, files, comments, verdict, verdicts, rounds, polish, verdictComment: comment, ignored, rejected, reviews, drift };
}

/** The polish of a pull request (src/polish.js), with a read error as a problem. */
export async function polishFacts(gh, config, pr, files, opts = {}) {
  const { polishOfPull } = await import('./polish.js');
  try {
    return await polishOfPull(gh, config, pr, files, opts);
  } catch (e) {
    return { slug: null, screens: [], shots: [], findings: [], problems: [`couldn't read the screens and shots of this pull request: ${e.message}`], notes: [] };
  }
}
