import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub, GitHubError, parseRepoUrl, normalizePR } from '../src/github.js';

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body), headers: init.headers });
    const path = url.replace('https://api.github.com', '');
    for (const [pattern, handler] of routes) {
      const m = path.match(pattern);
      if (m) {
        const { status = 200, json, text } = typeof handler === 'function' ? handler(m, init, calls) : handler;
        return {
          status,
          ok: status >= 200 && status < 300,
          statusText: String(status),
          json: async () => json,
          text: async () => text ?? JSON.stringify(json),
        };
      }
    }
    return { status: 404, ok: false, json: async () => ({ message: 'Not Found' }) };
  };
  fn.calls = calls;
  return fn;
}

test('parseRepoUrl understands https and ssh remotes', () => {
  assert.equal(parseRepoUrl('https://github.com/agenticmind-sh/sureship.git'), 'agenticmind-sh/sureship');
  assert.equal(parseRepoUrl('git@github.com:agenticmind-sh/sureship.git'), 'agenticmind-sh/sureship');
  assert.equal(parseRepoUrl('https://github.com/o/r'), 'o/r');
  assert.equal(parseRepoUrl('https://gitlab.com/o/r'), null);
});

test('requests use REST, the token and the API version header', async () => {
  const f = fakeFetch([[/^\/user$/, { json: { login: 'me' } }]]);
  const gh = new GitHub({ token: 't0k', repo: 'o/r', fetch: f });
  assert.deepEqual(await gh.me(), { login: 'me' });
  assert.equal(f.calls[0].headers.Authorization, 'Bearer t0k');
  assert.equal(f.calls[0].headers['X-GitHub-Api-Version'], '2022-11-28');
});

test('list endpoints read every page', async () => {
  const page = (n) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}.js` }));
  const f = fakeFetch([[/\/pulls\/7\/files\?per_page=100&page=(\d)/, (m) => ({ json: m[1] === '1' ? page(100) : page(5) })]]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  const files = await gh.listFiles(7);
  assert.equal(f.calls.length, 2);
  assert.equal(files.length, 100); // names are unique: page 2 repeats f0..f4
});

test('renamed files count under both names', async () => {
  const f = fakeFetch([[/\/pulls\/7\/files/, { json: [{ filename: 'new/a.js', previous_filename: 'db/migrations/a.js' }] }]]);
  const files = await new GitHub({ repo: 'o/r', fetch: f }).listFiles(7);
  assert.deepEqual(files, ['new/a.js', 'db/migrations/a.js']);
});

test('errors carry the status; a 5xx is retried once; a 4xx is not', async () => {
  let n = 0;
  const f = fakeFetch([[/\/pulls\/1$/, () => (++n === 1 ? { status: 502, json: { message: 'bad gateway' } } : { json: { number: 1, base: { ref: 'main' }, head: { sha: 'x' }, user: { login: 'u' } } })]]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  assert.equal((await gh.getPR(1)).number, 1);
  assert.equal(n, 2);
  const f2 = fakeFetch([[/\/pulls\/2$/, { status: 403, json: { message: 'Resource not accessible' } }]]);
  await assert.rejects(new GitHub({ repo: 'o/r', fetch: f2 }).getPR(2), (e) => e instanceof GitHubError && e.status === 403 && /Resource not accessible/.test(e.message));
  assert.equal(f2.calls.length, 1);
});

test('getFile returns raw text, or null when missing', async () => {
  const f = fakeFetch([[/\/contents\/\.sureship\/config\.json\?ref=main/, { text: '{"version":1}' }]]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  assert.equal(await gh.getFile('.sureship/config.json', 'main'), '{"version":1}');
  assert.equal(f.calls[0].headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(await gh.getFile('nope.json', 'main'), null);
});

test('listChecks merges check runs and the newest status per context', async () => {
  const f = fakeFetch([
    [/\/check-runs/, { json: { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'in_progress', conclusion: null }] } }],
    [/\/commits\/abc\/status$/, { json: { statuses: [{ context: 'sureship/verdict', state: 'success' }, { context: 'sureship/verdict', state: 'failure' }] } }],
  ]);
  const checks = await new GitHub({ repo: 'o/r', fetch: f }).listChecks('abc');
  assert.deepEqual(checks, [
    { name: 'build', kind: 'check', state: 'success' },
    { name: 'e2e', kind: 'check', state: 'pending' },
    { name: 'sureship/verdict', kind: 'status', state: 'success' },
  ]);
});

test('merge pins the reviewed commit', async () => {
  const f = fakeFetch([[/\/pulls\/7\/merge$/, { json: { merged: true } }]]);
  await new GitHub({ repo: 'o/r', fetch: f }).merge(7, { sha: 'abc', method: 'squash', title: 't' });
  assert.equal(f.calls[0].method, 'PUT');
  assert.deepEqual(f.calls[0].body, { sha: 'abc', merge_method: 'squash', commit_title: 't' });
});

test('createStatus posts the context and description', async () => {
  const f = fakeFetch([[/\/statuses\/abc$/, { status: 201, json: {} }]]);
  await new GitHub({ repo: 'o/r', fetch: f }).createStatus('abc', { state: 'failure', context: 'sureship/verdict', description: 'd', targetUrl: 'https://x' });
  assert.deepEqual(f.calls[0].body, { state: 'failure', context: 'sureship/verdict', description: 'd', target_url: 'https://x' });
});

test('normalizePR keeps what the engine needs', () => {
  const p = normalizePR({ number: 3, draft: true, mergeable: null, base: { ref: 'main' }, head: { sha: 's', ref: 'b', repo: { full_name: 'fork/r' } }, user: { login: 'a' }, labels: [{ name: 'sureship:skip' }] });
  assert.equal(p.draft, true);
  assert.equal(p.mergeable, null);
  assert.equal(p.headRepo, 'fork/r');
  assert.deepEqual(p.labels, ['sureship:skip']);
  assert.equal(p.body, '');
});

test('listOpenPulls reads every open pull request, drafts included', async () => {
  const f = fakeFetch([[/^\/repos\/o\/r\/pulls\?state=open&sort=created&direction=desc&per_page=100&page=1$/, { json: [{ number: 3, title: 't', draft: true, head: { sha: 'abc', ref: 'x' }, user: { login: 'ana' } }] }]]);
  const prs = await new GitHub({ repo: 'o/r', fetch: f }).listOpenPulls();
  assert.deepEqual(prs.map((p) => [p.number, p.draft, p.headSha, p.author]), [[3, true, 'abc', 'ana']]);
});

test('permission reads the base permission, so a custom role built on write counts; mergeBase reads the compare', async () => {
  const f = fakeFetch([
    [/\/collaborators\/ana\/permission$/, { json: { permission: 'write', role_name: 'release-captain' } }],
    [/\/collaborators\/bob\/permission$/, { json: { permission: 'read', role_name: 'triage' } }],
    [/\/compare\/main\.\.\.abc$/, { json: { merge_base_commit: { sha: 'f'.repeat(40) } } }],
  ]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  assert.equal(await gh.permission('ana'), 'write');
  assert.equal(await gh.permission('bob'), 'read');
  assert.equal(await gh.permission('nobody'), 'none');
  assert.equal(await gh.mergeBase('main', 'abc'), 'f'.repeat(40));
  assert.equal(await gh.mergeBase('main', 'zzz'), null);
  const { withWriters } = await import('../src/github.js');
  const marked = await withWriters(gh, [{ login: 'ana', state: 'APPROVED' }, { login: 'bob', state: 'APPROVED' }, { login: 'cy', state: 'COMMENTED' }]);
  assert.deepEqual(marked.map((r) => r.writer), [true, false, undefined]);
});

test("withWriters looks up the role of a comment review holding the owner's sign-off line", async () => {
  const f = fakeFetch([
    [/\/collaborators\/dev\/permission$/, { json: { permission: 'admin' } }],
    [/\/collaborators\/sam\/permission$/, { status: 500, json: { message: 'boom' } }],
  ]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  const { withWriters } = await import('../src/github.js');
  const line = 'Sureship-Owner-Signoff: ran the migration on a copy of production';
  const marked = await withWriters(gh, [
    { login: 'dev', state: 'COMMENTED', body: line },
    { login: 'sam', state: 'COMMENTED', body: line },
    { login: 'cy', state: 'COMMENTED', body: '```\n' + line + '\n```' },
  ]);
  assert.deepEqual(marked.map((r) => [r.role, r.writer]), [['admin', true], ['none', false], [undefined, undefined]]);
  assert.match(marked[1].writerError, /500/);
});

test('findPulls reads every page of a branch\'s pull requests, merged ones marked', async () => {
  const one = (n, merged) => ({ number: n, state: 'closed', merged_at: merged ? '2026-12-15T10:00:00Z' : null, created_at: '2026-12-15T09:00:00Z', base: { ref: 'main' }, head: { sha: 's', ref: 'sureship/a/01-x', repo: { full_name: 'o/r' } }, user: { login: 'dev' }, labels: [] });
  const f = fakeFetch([[/^\/repos\/o\/r\/pulls\?state=all&head=o%3Asureship%2Fa%2F01-x&per_page=100&page=(\d)$/, (m) => ({ json: m[1] === '1' ? Array.from({ length: 100 }, (_, i) => one(200 - i, false)) : [one(40, true)] })]]);
  const gh = new GitHub({ token: 't', repo: 'o/r', fetch: f });
  const prs = await gh.findPulls('sureship/a/01-x');
  assert.equal(prs.length, 101);
  assert.deepEqual([prs.at(-1).number, prs.at(-1).merged, prs[0].merged, prs[0].createdAt], [40, true, false, '2026-12-15T09:00:00Z']);
});

test('writers lists everyone who can push, maintain or administer the repository, across pages', async () => {
  const user = (login, perms) => ({ login, permissions: { pull: true, triage: false, push: false, maintain: false, admin: false, ...perms } });
  const page1 = [user('zach', { admin: true, push: true }), ...Array.from({ length: 99 }, (_, i) => user(`reader${i}`, {}))];
  const f = fakeFetch([[/^\/repos\/o\/r\/collaborators\?affiliation=all&per_page=100&page=(\d)$/, (m) => ({ json: m[1] === '1' ? page1 : [user('sam', { push: true }), user('mo', { maintain: true }), user('tri', { triage: true })] })]]);
  const gh = new GitHub({ repo: 'o/r', fetch: f });
  assert.deepEqual(await gh.writers(), ['zach', 'sam', 'mo']);
});
