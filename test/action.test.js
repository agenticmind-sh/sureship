import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prFromEvent, main } from '../src/action.js';
import { renderComment } from '../src/verdict.js';
import { KEYS_SETTING, signed, verdict } from './helpers.js';

const CONFIG = JSON.stringify({ version: 1, reviewers: { keys: KEYS_SETTING } });

test('finds the pull request in each event the workflow listens to', () => {
  assert.equal(prFromEvent('pull_request_target', { pull_request: { number: 4 } }), 4);
  assert.equal(prFromEvent('pull_request_review', { pull_request: { number: 5 } }), 5);
  assert.equal(prFromEvent('issue_comment', { issue: { number: 6, pull_request: {} } }), 6);
  assert.equal(prFromEvent('issue_comment', { issue: { number: 6 } }), null, 'comments on issues are ignored');
});

function env(event, name = 'pull_request_target') {
  const dir = mkdtempSync(join(tmpdir(), 'sureship-action-'));
  writeFileSync(join(dir, 'event.json'), JSON.stringify(event));
  writeFileSync(join(dir, 'summary.md'), '');
  return {
    GITHUB_EVENT_PATH: join(dir, 'event.json'),
    GITHUB_EVENT_NAME: name,
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_TOKEN: 't',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '99',
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
  };
}

function fetchFor(routes, posted) {
  return async (url, init) => {
    const path = url.replace('https://api.github.com', '');
    if (init.method === 'POST' && /\/statuses\//.test(path)) {
      posted.push({ path, body: JSON.parse(init.body) });
      return { status: 201, ok: true, json: async () => ({}) };
    }
    for (const [re, res] of routes) {
      if (re.test(path)) return { status: res.status || 200, ok: (res.status || 200) < 300, json: async () => res.json, text: async () => res.text ?? JSON.stringify(res.json) };
    }
    return { status: 404, ok: false, json: async () => ({ message: 'Not Found' }) };
  };
}

const PR = { number: 4, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: 'a'.repeat(40) }, user: { login: 'dev' }, labels: [] };

test('posts the status with a link to the run and writes the job summary', async () => {
  const e = env({ pull_request: { number: 4 } });
  const posted = [];
  const f = fetchFor([
    [/\/pulls\/4$/, { json: PR }],
    [/\/contents\//, { text: CONFIG }],
    [/\/pulls\/4\/files/, { json: [] }],
    [/\/issues\/4\/comments/, { json: [] }],
    [/\/pulls\/4\/reviews/, { json: [] }],
  ], posted);
  const code = await main(e, { fetch: f });
  assert.equal(code, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.context, 'sureship/verdict');
  assert.equal(posted[0].body.state, 'failure');
  assert.equal(posted[0].body.target_url, 'https://github.com/o/r/actions/runs/99');
  assert.match(readFileSync(e.GITHUB_STEP_SUMMARY, 'utf8'), /no Sureship review/);
});

test('end to end: a signed verdict turns the status green; the same verdict unsigned does not', async () => {
  const v = verdict({ pr: 4, evidence: [] });
  const comments = (body, login) => [{ id: 1, body, user: { login }, created_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:00:00Z' }];
  const runWith = async (list) => {
    const posted = [];
    const f = fetchFor([
      [/\/pulls\/4$/, { json: PR }],
      [/\/contents\//, { text: JSON.stringify({ version: 1, reviewers: { keys: KEYS_SETTING }, gates: [] }) }],
      [/\/pulls\/4\/files/, { json: [{ filename: 'src/a.js' }] }],
      [/\/issues\/4\/comments/, { json: list }],
      [/\/pulls\/4\/reviews/, { json: [] }],
    ], posted);
    assert.equal(await main(env({ pull_request: { number: 4 } }), { fetch: f }), 0);
    return posted[0].body;
  };
  const good = await runWith(comments(renderComment(signed(v)), 'sureship-reviewer'));
  assert.equal(good.state, 'success', good.description);
  const forged = await runWith(comments(renderComment(v), 'repo-admin'));
  assert.equal(forged.state, 'failure');
  assert.match(forged.description, /The verdict comment by repo-admin was ignored: it is not signed/);
});

test('fails closed with an error status when GitHub cannot be read', async () => {
  const e = env({ pull_request: { number: 4 } });
  const posted = [];
  const f = fetchFor([
    [/\/pulls\/4$/, { json: PR }],
    [/\/contents\//, { text: '{"version":1}' }],
    [/\/pulls\/4\/files/, { status: 403, json: { message: 'nope' } }],
    [/\/issues\/4\/comments/, { json: [] }],
    [/\/pulls\/4\/reviews/, { json: [] }],
  ], posted);
  const code = await main(e, { fetch: f });
  assert.equal(code, 1);
  assert.equal(posted[0].body.state, 'error');
  assert.match(posted[0].body.description, /^Sureship could not run/);
});

test('does nothing for events that are not about a pull request', async () => {
  const code = await main(env({ issue: { number: 1 } }, 'issue_comment'), { fetch: async () => assert.fail('no calls expected') });
  assert.equal(code, 0);
});
