// A fake GitHub REST server for the evals, on 127.0.0.1. It answers from a local bare git
// repository, the project's `origin`, so pull requests, files, compares and merges are real git.
// It implements only the endpoints Sureship's commands call (see src/github.js); any other
// request gets a 501 and is recorded in `unhandled`, so an eval can fail on it.
//
// What a person or GitHub itself does (an approving review, branch protection, a teammate's pull
// request) is set by the harness through the methods at the end, never through the API.

import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';

const API_VERSION_HEADER = 'x-github-api-version';

export class FakeGitHub {
  /**
   * bare: the path of the bare repository. repo: owner/name. login: the account the token is.
   * env: the environment git runs with (no user or system config).
   */
  constructor({ bare, repo, login = 'dev', env = process.env }) {
    this.bare = bare;
    this.repo = repo;
    this.login = login;
    this.env = env;
    this.pulls = new Map();
    this.comments = new Map(); // pr number -> [comment]
    this.statuses = new Map(); // sha -> [status], newest last
    this.checkRuns = new Map(); // sha -> [check run]
    this.perms = new Map([[login, 'write']]);
    this.protection = new Map(); // branch -> [required contexts]
    this.nextNumber = 1;
    this.nextComment = 1000;
    this.requests = [];
    this.unhandled = [];
    this.lastTime = 0;
    this.memo = new Map(); // answers that depend only on commit shas, which never change
  }

  /** The value of `fn()` for a key made of commit shas only, computed once. */
  once(key, fn) {
    if (!this.memo.has(key)) this.memo.set(key, fn());
    return this.memo.get(key);
  }

  // ---- git ----------------------------------------------------------------------

  git(args, { allowFail = false } = {}) {
    try {
      return execFileSync('git', args, { cwd: this.bare, env: this.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).replace(/\n$/, '');
    } catch (e) {
      if (allowFail) return null;
      throw e;
    }
  }

  /** A ref (branch name, heads/<b>, sha) as a commit sha, or null. */
  resolve(ref) {
    if (!ref) return null;
    const r = String(ref);
    if (/^[0-9a-f]{40}$/.test(r)) return this.once(`sha ${r}`, () => this.git(['rev-parse', '--verify', '--quiet', `${r}^{commit}`], { allowFail: true }));
    const tries = r.startsWith('heads/') ? [`refs/${r}`] : [`refs/heads/${r}`, r];
    for (const t of tries) {
      const sha = this.git(['rev-parse', '--verify', '--quiet', `${t}^{commit}`], { allowFail: true });
      if (sha) return sha;
    }
    return null;
  }

  isAncestor(a, b) {
    return this.git(['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null;
  }

  commitJson(sha) {
    return this.once(`commit ${sha}`, () => this.readCommit(sha));
  }

  readCommit(sha) {
    const out = this.git(['show', '-s', '--format=%H%n%P%n%aI%n%B', sha]);
    const [h, parents, date, ...msg] = out.split('\n');
    return {
      sha: h,
      parents: parents ? parents.split(' ').map((p) => ({ sha: p })) : [],
      commit: { message: msg.join('\n').replace(/\n+$/, ''), author: { date: isoZ(date) } },
    };
  }

  /** A monotonic ISO time, so two events never share a millisecond. */
  now() {
    const t = Math.max(Date.now(), this.lastTime + 1);
    this.lastTime = t;
    return new Date(t).toISOString();
  }

  // ---- pull requests --------------------------------------------------------------

  /** Keep an open pull request's head on its branch tip, and refs/pull/<n>/head with it. */
  refresh(p) {
    if (p.state === 'open') {
      const tip = this.resolve(p.headRef);
      if (tip && tip !== p.headSha) {
        p.headSha = tip;
        p.updatedAt = this.now();
      }
    }
    if (p.refWritten !== p.headSha) {
      this.git(['update-ref', `refs/pull/${p.number}/head`, p.headSha]);
      p.refWritten = p.headSha;
    }
    return p;
  }

  baseSha(p) {
    return p.merged ? p.baseAtMerge : this.resolve(p.baseRef);
  }

  /** The commits a pull request adds to its base, oldest first. */
  ownCommits(p) {
    const base = this.baseSha(p);
    return this.once(`own ${base} ${p.headSha}`, () => {
      const list = this.git(['rev-list', '--reverse', `${base}..${p.headSha}`]);
      return list ? list.split('\n') : [];
    });
  }

  changedFiles(p) {
    const base = this.baseSha(p);
    return this.once(`files ${base} ${p.headSha}`, () => this.readChangedFiles(base, p.headSha)).map((f) => ({ ...f }));
  }

  readChangedFiles(base, head) {
    const p = { headSha: head };
    const mb = this.git(['merge-base', base, p.headSha], { allowFail: true }) || base;
    const numstat = this.git(['diff', '--numstat', '--no-renames', mb, p.headSha]);
    const status = this.git(['diff', '--name-status', '--no-renames', mb, p.headSha]);
    const kind = new Map(status.split('\n').filter(Boolean).map((l) => {
      const [s, f] = l.split('\t');
      return [f, s === 'A' ? 'added' : s === 'D' ? 'removed' : 'modified'];
    }));
    return numstat.split('\n').filter(Boolean).map((l) => {
      const [a, d, f] = l.split('\t');
      return { filename: f, status: kind.get(f) || 'modified', additions: Number(a) || 0, deletions: Number(d) || 0, changes: (Number(a) || 0) + (Number(d) || 0) };
    });
  }

  mergeable(p) {
    if (p.state !== 'open') return null;
    const base = this.resolve(p.baseRef);
    return this.once(`mergeable ${base} ${p.headSha}`, () => this.git(['merge-tree', '--write-tree', '--no-messages', base, p.headSha], { allowFail: true }) !== null);
  }

  pullJson(p) {
    this.refresh(p);
    const mergeable = this.mergeable(p);
    let commits = null;
    let changed = null;
    try {
      commits = this.ownCommits(p).length;
      changed = this.changedFiles(p).length;
    } catch {
      // a base that is gone: GitHub would still answer
    }
    return {
      number: p.number,
      title: p.title,
      body: p.body,
      state: p.state,
      draft: p.draft,
      merged: p.merged,
      merged_at: p.mergedAt,
      merge_commit_sha: p.mergeCommitSha,
      mergeable,
      mergeable_state: p.state !== 'open' ? 'unknown' : mergeable === false ? 'dirty' : p.draft ? 'draft' : 'clean',
      commits,
      changed_files: changed,
      base: { ref: p.baseRef, sha: this.baseSha(p) },
      head: { ref: p.headRef, sha: p.headSha, repo: { full_name: this.repo } },
      user: { login: p.author, type: 'User' },
      labels: p.labels.map((name) => ({ name })),
      created_at: p.createdAt,
      updated_at: p.updatedAt,
      html_url: `https://github.com/${this.repo}/pull/${p.number}`,
    };
  }

  /** Open a pull request, as the API does. Returns the pull request. */
  openPull({ title, head, base, body = '', draft = false, author = this.login }) {
    const headSha = this.resolve(head);
    if (!headSha) throw httpError(422, `head branch ${head} does not exist`);
    if (!this.resolve(base)) throw httpError(422, `base branch ${base} does not exist`);
    if ([...this.pulls.values()].some((p) => p.state === 'open' && p.headRef === head && p.baseRef === base)) throw httpError(422, `A pull request already exists for ${head}`);
    const at = this.now();
    const p = { number: this.nextNumber++, title, body: body || '', state: 'open', draft: Boolean(draft), merged: false, mergedAt: null, mergeCommitSha: null, baseAtMerge: null, headRef: head, headSha, baseRef: base, author, labels: [], createdAt: at, updatedAt: at, reviews: [], events: [] };
    this.pulls.set(p.number, p);
    this.comments.set(p.number, []);
    this.refresh(p);
    return p;
  }

  mergePull(p, { sha, merge_method: method = 'merge', commit_title: title, commit_message: message }) {
    this.refresh(p);
    if (p.state !== 'open') throw httpError(405, 'Pull Request is not mergeable');
    if (sha && sha !== p.headSha) throw httpError(409, 'Head branch was modified. Review and try the merge again.');
    const base = this.resolve(p.baseRef);
    const tree = this.git(['merge-tree', '--write-tree', '--no-messages', base, p.headSha], { allowFail: true });
    if (tree === null) throw httpError(405, 'Pull Request has merge conflicts');
    const text = [title || `Merge pull request #${p.number}`, message].filter(Boolean).join('\n\n');
    let commit;
    if (method === 'squash') commit = this.git(['commit-tree', tree.split('\n')[0], '-p', base, '-m', text]);
    else if (method === 'merge') commit = this.git(['commit-tree', tree.split('\n')[0], '-p', base, '-p', p.headSha, '-m', text]);
    else throw httpError(405, `merge method ${method} is not supported by this fake`);
    this.git(['update-ref', `refs/heads/${p.baseRef}`, commit, base]);
    p.state = 'closed';
    p.merged = true;
    p.mergedAt = this.now();
    p.updatedAt = p.mergedAt;
    p.mergeCommitSha = commit;
    p.baseAtMerge = base;
    return { sha: commit, merged: true, message: 'Pull Request successfully merged' };
  }

  // ---- the HTTP server -----------------------------------------------------------

  async start() {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this.url;
  }

  async stop() {
    if (this.server) await new Promise((ok) => this.server.close(ok));
  }

  async handle(req, res) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://x');
    const send = (status, data, { raw = false } = {}) => {
      res.writeHead(status, { 'Content-Type': raw ? 'text/plain; charset=utf-8' : 'application/json' });
      res.end(raw ? data : status === 204 ? '' : JSON.stringify(data));
    };
    this.requests.push(`${req.method} ${url.pathname}`);
    try {
      if (!req.headers.authorization) throw httpError(401, 'Requires authentication');
      if (!req.headers[API_VERSION_HEADER]) throw httpError(400, 'X-GitHub-Api-Version is missing');
      const json = body ? JSON.parse(body) : undefined;
      const raw = String(req.headers.accept || '').includes('raw');
      const out = this.route(req.method, url, json, { raw });
      if (out === undefined) {
        this.unhandled.push(`${req.method} ${url.pathname}${url.search}`);
        return send(501, { message: `the eval's fake GitHub does not implement ${req.method} ${url.pathname}` });
      }
      send(out.status || 200, out.data, { raw: out.raw });
    } catch (e) {
      if (e.status) return send(e.status, { message: e.message });
      send(500, { message: `fake GitHub error: ${e.message}` });
    }
  }

  route(method, url, json, { raw }) {
    const path = decodeURIComponent(url.pathname);
    const q = url.searchParams;
    const ok = (data, status = 200) => ({ status, data });
    if (method === 'GET' && path === '/user') return ok({ login: this.login, type: 'User' });
    const prefix = `/repos/${this.repo}`;
    if (!path.startsWith(prefix)) return undefined;
    const p = path.slice(prefix.length);
    let m;

    if (method === 'GET' && p === '') return ok({ full_name: this.repo, name: this.repo.split('/')[1], default_branch: 'main', private: true });

    // pull requests
    if (p === '/pulls' && method === 'GET') {
      const state = q.get('state') || 'open';
      let list = [...this.pulls.values()].map((x) => this.refresh(x));
      if (state !== 'all') list = list.filter((x) => x.state === state);
      if (q.get('head')) list = list.filter((x) => `${this.repo.split('/')[0]}:${x.headRef}` === q.get('head'));
      if (q.get('base')) list = list.filter((x) => x.baseRef === q.get('base'));
      list.sort((a, b) => b.number - a.number);
      return ok(page(list.map((x) => this.pullJson(x)), q));
    }
    if (p === '/pulls' && method === 'POST') return ok(this.pullJson(this.openPull(json)), 201);
    if ((m = /^\/pulls\/(\d+)$/.exec(p))) {
      const pr = this.pull(m[1]);
      if (method === 'GET') return ok(this.pullJson(pr));
      if (method === 'PATCH') {
        if (typeof json.body === 'string') pr.body = json.body;
        if (typeof json.title === 'string') pr.title = json.title;
        pr.updatedAt = this.now();
        return ok(this.pullJson(pr));
      }
    }
    if ((m = /^\/pulls\/(\d+)\/files$/.exec(p)) && method === 'GET') return ok(page(this.changedFiles(this.refresh(this.pull(m[1]))), q));
    if ((m = /^\/pulls\/(\d+)\/commits$/.exec(p)) && method === 'GET') {
      const pr = this.refresh(this.pull(m[1]));
      return ok(page(this.ownCommits(pr).map((sha) => this.commitJson(sha)), q));
    }
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(p)) && method === 'GET') {
      const pr = this.pull(m[1]);
      return ok(page(pr.reviews.map((r) => ({ id: r.id, user: { login: r.login, type: r.type || 'User' }, state: r.state, commit_id: r.commitId, submitted_at: r.submittedAt, body: r.body })), q));
    }
    if ((m = /^\/pulls\/(\d+)\/merge$/.exec(p)) && method === 'PUT') return ok(this.mergePull(this.pull(m[1]), json || {}));

    // comments and events
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(p))) {
      const list = this.comments.get(Number(m[1]));
      if (!list) throw httpError(404, 'Not Found');
      if (method === 'GET') return ok(page(list, q));
      if (method === 'POST') {
        const at = this.now();
        const c = { id: this.nextComment++, body: json.body, user: { login: this.login, type: 'User' }, created_at: at, updated_at: at, html_url: `https://github.com/${this.repo}/pull/${m[1]}#issuecomment-${this.nextComment - 1}` };
        list.push(c);
        return ok(c, 201);
      }
    }
    if ((m = /^\/issues\/comments\/(\d+)$/.exec(p)) && method === 'PATCH') {
      for (const list of this.comments.values()) {
        const c = list.find((x) => x.id === Number(m[1]));
        if (c) {
          c.body = json.body;
          c.updated_at = this.now();
          return ok(c);
        }
      }
      throw httpError(404, 'Not Found');
    }
    if ((m = /^\/issues\/(\d+)\/events$/.exec(p)) && method === 'GET') return ok(page(this.pull(m[1]).events, q));
    if ((m = /^\/collaborators\/([^/]+)\/permission$/.exec(p)) && method === 'GET') {
      const perm = this.perms.get(m[1]);
      if (!perm) throw httpError(404, 'Not Found');
      return ok({ permission: perm, role_name: perm });
    }

    // files and trees
    if ((m = /^\/contents(?:\/(.*))?$/.exec(p)) && method === 'GET') {
      const sha = this.resolve(q.get('ref') || 'main');
      if (!sha) throw httpError(404, 'No commit found for the ref');
      const rel = (m[1] || '').replace(/\/$/, '');
      const type = this.once(`type ${sha}:${rel}`, () => this.git(['cat-file', '-t', `${sha}:${rel}`], { allowFail: true }));
      if (!type) throw httpError(404, 'Not Found');
      if (type === 'tree') {
        return ok(this.once(`dir ${sha}:${rel}`, () => this.git(['ls-tree', `${sha}:${rel}`]).split('\n').filter(Boolean).map((l) => {
          const [meta, name] = l.split('\t');
          const [, t, s] = meta.split(' ');
          return { name, path: rel ? `${rel}/${name}` : name, sha: s, type: t === 'tree' ? 'dir' : t === 'commit' ? 'submodule' : 'file' };
        })));
      }
      const text = this.once(`blob ${sha}:${rel}`, () => blobText(this, sha, rel));
      if (raw) return { status: 200, data: text, raw: true };
      return ok({ type: 'file', path: rel, encoding: 'base64', content: Buffer.from(text).toString('base64') });
    }
    if ((m = /^\/git\/trees\/(.+)$/.exec(p)) && method === 'GET') {
      const sha = this.resolve(m[1]);
      if (!sha) throw httpError(404, 'Not Found');
      const tree = this.once(`tree ${sha}`, () => this.git(['ls-tree', '-r', '--full-tree', sha]).split('\n').filter(Boolean).map((l) => {
        const [meta, path] = l.split('\t');
        const [mode, type, s] = meta.split(' ');
        return { path, mode, type, sha: s };
      }));
      return ok({ sha, tree, truncated: false });
    }

    // commits and compares
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(p)) && method === 'GET') {
      const base = this.resolve(m[1]);
      const head = this.resolve(m[2]);
      if (!base || !head) throw httpError(404, 'Not Found');
      return ok(this.once(`compare ${base} ${head}`, () => this.compare(base, head)));
    }
    if ((m = /^\/commits\/(.+)\/pulls$/.exec(p)) && method === 'GET') {
      const sha = this.resolve(m[1]);
      if (!sha) throw httpError(422, 'No commit found');
      const list = [...this.pulls.values()].filter((x) => x.mergeCommitSha === sha || this.ownCommits(x).includes(sha));
      return ok(list.map((x) => this.pullJson(x)));
    }
    if ((m = /^\/commits\/(.+)\/check-runs$/.exec(p)) && method === 'GET') {
      const runs = this.checkRuns.get(this.resolve(m[1])) || [];
      return ok({ total_count: runs.length, check_runs: page(runs, q) });
    }
    if ((m = /^\/commits\/(.+)\/status$/.exec(p)) && method === 'GET') {
      const list = [...(this.statuses.get(this.resolve(m[1])) || [])].reverse();
      const state = list.some((s) => s.state === 'failure' || s.state === 'error') ? 'failure' : list.some((s) => s.state === 'pending') ? 'pending' : list.length ? 'success' : 'pending';
      return ok({ state, statuses: list });
    }
    if ((m = /^\/commits\/(.+)$/.exec(p)) && method === 'GET') {
      const sha = this.resolve(m[1]);
      if (!sha) throw httpError(422, `No commit found for SHA: ${m[1]}`);
      return ok(this.commitJson(sha));
    }
    if ((m = /^\/statuses\/([0-9a-f]{40})$/.exec(p)) && method === 'POST') {
      const s = { state: json.state, context: json.context, description: json.description, target_url: json.target_url || null, created_at: this.now() };
      if (!this.statuses.has(m[1])) this.statuses.set(m[1], []);
      this.statuses.get(m[1]).push(s);
      return ok(s, 201);
    }

    // branches and their rules
    if ((m = /^\/branches\/(.+)$/.exec(p)) && method === 'GET') {
      if (!this.resolve(`heads/${m[1]}`)) throw httpError(404, 'Branch not found');
      const contexts = this.protection.get(m[1]);
      return ok({ name: m[1], protected: Boolean(contexts), protection: contexts ? { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts } } : { enabled: false } });
    }
    if ((m = /^\/rules\/branches\/(.+)$/.exec(p)) && method === 'GET') return ok(page([], q));
    return undefined;
  }

  compare(base, head) {
    const mb = this.git(['merge-base', base, head], { allowFail: true });
    if (!mb) throw httpError(404, 'No common ancestor');
    const ahead = Number(this.git(['rev-list', '--count', `${base}..${head}`]));
    const behind = Number(this.git(['rev-list', '--count', `${head}..${base}`]));
    const status = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'identical';
    const shas = ahead ? this.git(['rev-list', '--reverse', `${base}..${head}`]).split('\n').slice(0, 250) : [];
    const files = this.git(['diff', '--name-only', '--no-renames', mb, head]).split('\n').filter(Boolean).slice(0, 300);
    return { status, ahead_by: ahead, behind_by: behind, total_commits: ahead, merge_base_commit: { sha: mb }, commits: shas.map((s) => this.commitJson(s)), files: files.map((filename) => ({ filename })) };
  }

  pull(n) {
    const pr = this.pulls.get(Number(n));
    if (!pr) throw httpError(404, 'Not Found');
    return pr;
  }

  // ---- what people and GitHub do, set by the harness -------------------------------

  /** A person's review on GitHub: an approval, or a comment with a sign-off line. */
  addReview(number, { login, state = 'APPROVED', body = '', commitId }) {
    const pr = this.refresh(this.pull(number));
    const r = { id: pr.reviews.length + 1, login, state, body, commitId: commitId || pr.headSha, submittedAt: this.now() };
    pr.reviews.push(r);
    return r;
  }

  /** Give an account a role on the repository. */
  grant(login, permission = 'write') {
    this.perms.set(login, permission);
  }

  /** Require status checks on a branch, as a repository admin does in Settings > Branches. */
  requireChecks(branch, contexts) {
    this.protection.set(branch, contexts);
  }

  /** The newest status of a context on a commit, or null. */
  status(sha, context) {
    const list = this.statuses.get(sha) || [];
    return [...list].reverse().find((s) => s.context === context) || null;
  }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Slice a list the way GitHub pages it (per_page, page). */
function page(list, q) {
  const per = Math.min(Number(q.get('per_page') || 30), 100);
  const n = Math.max(Number(q.get('page') || 1), 1);
  return list.slice((n - 1) * per, n * per);
}

/** git's %aI time as GitHub writes it: UTC with a Z. */
function isoZ(date) {
  return new Date(date).toISOString().replace(/\.000Z$/, 'Z');
}

/** A file's text at a commit, exactly (the git helper drops a final newline). */
function blobText(fake, sha, rel) {
  return execFileSync('git', ['cat-file', 'blob', `${sha}:${rel}`], { cwd: fake.bare, env: fake.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
