// `sureship qa --since <tag>`: the release QA checklist, built from what merged since the tag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runQa, collectRelease, renderChecklist, testSteps, prFromCommit, resolveVersion } from '../src/commands/qa.js';
import { GitHub } from '../src/github.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00Z');

function g(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
}

function put(root, file, text = `${file}\n`) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
  g(root, 'add', file);
}

/**
 * A repo released as v1.0.0, then three pull requests merged in the three ways GitHub merges:
 * a squash (#12, with test steps), a merge commit (#13) and a squash with no steps (#14),
 * and one commit pushed straight to main.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-qa-'));
  g(root, 'init', '-q', '-b', 'main');
  put(root, 'package.json', JSON.stringify({ name: 'app', version: '1.1.0' }));
  put(root, 'src/ui/date.js');
  g(root, 'commit', '-qm', 'first');
  g(root, 'tag', 'v1.0.0');
  put(root, 'src/ui/date.js', 'fixed\n');
  put(root, 'src/ui/format.js');
  g(root, 'commit', '-qm', 'Show dates in the user\'s locale (#12)', '-m', 'Before: dates were US-style.\n\n## How to test\n1. Set the language to French.\n2. Open an invoice: the date reads 15/12/2026.\n- [x] checked on Safari\n\n## Notes\nnothing');
  g(root, 'checkout', '-qb', 'feature/api');
  put(root, 'api/orders.go');
  g(root, 'commit', '-qm', 'orders endpoint');
  g(root, 'checkout', '-q', 'main');
  g(root, 'merge', '-q', '--no-ff', 'feature/api', '-m', 'Merge pull request #13 from someone/feature/api', '-m', 'Add the orders endpoint');
  put(root, 'src/ui/menu.js');
  put(root, 'api/menu.go');
  g(root, 'commit', '-qm', 'Tidy the menu (#14)');
  put(root, 'README.md', 'hotfix\n');
  g(root, 'commit', '-qm', 'Fix a typo in the readme');
  return root;
}

test('a fixture with three merged pull requests gives a checklist that names all three', async () => {
  const root = fixture();
  const r = await runQa({ root, since: 'v1.0.0', now: NOW });
  assert.equal(r.file, '.sureship/releases/1.1.0/qa.md');
  const text = readFileSync(join(root, r.file), 'utf8');
  assert.equal(text, r.text);
  for (const n of [12, 13, 14]) assert.match(text, new RegExp(`^- \\[ \\] #${n} `, 'm'), text);
  assert.match(text, /^# QA checklist: 1\.1\.0$/m);
  assert.match(text, /^3 pull requests merged since v1\.0\.0, in 2 areas, up to `[0-9a-f]{7}`, and 1 commit pushed without one\.$/m);
  // grouped by area: the area most of a change's files fall in
  const ui = text.indexOf('## ui');
  const api = text.indexOf('## api');
  assert.ok(api > 0 && ui > api, text);
  assert.ok(text.indexOf('#13 Add the orders endpoint') > api && text.indexOf('#13') < ui, 'the merge commit is titled by its pull request');
  assert.ok(text.indexOf('#12 Show dates') > ui);
  // what to test and how
  assert.match(text, /- How to test, from the commit message:\n\n {4}1\. Set the language to French\.\n {4}2\. Open an invoice: the date reads 15\/12\/2026\.\n {4}- \[ \] checked on Safari\n/);
  assert.doesNotMatch(text, /nothing/, 'the steps stop at the next heading');
  assert.match(text, /#14 Tidy the menu\n  - Changed: `api\/menu\.go`, `src\/ui\/menu\.js`\n  - Also touches: (api|ui)\n  - How to test: the commit message gives no test steps\. Read the change/);
  assert.match(text, /## Pushed without a pull request[\s\S]*- \[ \] `[0-9a-f]{7}` Fix a typo in the readme \(root\): `README\.md`/);
});

test('lessons whose paths a change touches become checks to run again, and work items are named', async () => {
  const root = fixture();
  mkdirSync(join(root, '.sureship/lessons'), { recursive: true });
  writeFileSync(join(root, '.sureship/lessons/ui.md'), '# Lessons: ui\n\n## 2026-11-01: Locale dates\n- paths: src/ui/**\n- from: #4\n- what: dates ignored the locale\n- rule: Dates follow the user\'s locale, never a fixed format.\n');
  mkdirSync(join(root, '.sureship/work/date-format'), { recursive: true });
  writeFileSync(join(root, '.sureship/work/date-format/work.json'), JSON.stringify({ schema: 'sureship/work@1', slug: 'date-format', title: 'Dates', path: 'review-only', pr: 12, createdAt: '2026-12-01T00:00:00Z' }));
  const { text } = await runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW });
  assert.match(text, /#12 Show dates[\s\S]*?  - Work item: date-format[\s\S]*?  - \[ \] Check again: Dates follow the user's locale, never a fixed format\. \(lesson from #4\)/);
  assert.equal(text.match(/- \[ \] Check again/g).length, 2, 'once for #12 and once for #14, which both touch src/ui');
  assert.ok(!existsSync(join(root, '.sureship/releases')), 'a dry run writes nothing');
});

test('with GitHub, titles, steps and authors come from the pull request, and a rebase merge is found', async () => {
  const root = fixture();
  put(root, 'src/ui/theme.js');
  g(root, 'commit', '-qm', 'Dark theme colours'); // a rebase merge: no number in the subject
  const rebased = g(root, 'rev-parse', 'HEAD');
  const shaOf = (text) => g(root, 'log', '--format=%H', '-1', '-F', `--grep=${text}`);
  const mergedAs = { 12: shaOf('(#12)'), 13: shaOf('#13'), 14: shaOf('(#14)'), 15: rebased };
  const asked = [];
  const gh = {
    repo: 'o/r',
    async commitPulls(sha) {
      asked.push(sha);
      return sha === rebased
        ? [
            { number: 15, title: 'Dark theme', mergedAt: '2026-12-10T00:00:00Z', mergeCommitSha: rebased },
            { number: 9, title: 'old', mergedAt: null, mergeCommitSha: null },
            { number: 16, title: 'a sync that also holds it', mergedAt: '2026-12-11T00:00:00Z', mergeCommitSha: 'e'.repeat(40) },
          ]
        : [];
    },
    async getPR(n) {
      if (n === 13) throw Object.assign(new Error('Not Found'), { status: 404 });
      return { number: n, title: `Live title ${n}`, body: n === 14 ? '### QA\nOpen the menu twice.' : '', author: 'alice', url: `https://github.com/o/r/pull/${n}`, merged: true, mergeCommitSha: mergedAs[n] };
    },
  };
  const r = await collectRelease({ root, gh, since: 'v1.0.0', version: '1.1.0', now: NOW });
  assert.deepEqual(r.prs.map((p) => p.number), [12, 14, 15]);
  assert.deepEqual(asked.length, 2, 'GitHub is asked only about commits with no number: the readme fix and the rebase');
  const by = Object.fromEntries(r.prs.map((p) => [p.number, p]));
  assert.equal(by[12].title, 'Live title 12');
  assert.equal(by[12].steps, null, "the live description has no steps, and it is the pull request's word");
  assert.ok(!by[13] && r.direct.some((d) => /Merge pull request #13/.test(d.subject)), 'a number GitHub does not know as a pull request is a commit on its own');
  assert.deepEqual(by[14].steps, ['Open the menu twice.']);
  assert.equal(by[15].title, 'Live title 15');
  assert.deepEqual(r.direct.map((d) => d.subject).sort(), ['Fix a typo in the readme', 'Merge pull request #13 from someone/feature/api']);
  const text = renderChecklist(r);
  assert.match(text, /#14 Live title 14 \(@alice\)[\s\S]*How to test, from the pull request:\n\n {4}Open the menu twice\./);
  assert.doesNotMatch(text, /from git only/);
});

test('qa refuses without a tag, with an unknown or later tag, over an existing checklist, or with nothing merged', async () => {
  const root = fixture();
  await assert.rejects(runQa({ root, now: NOW }), /give the last release: `sureship qa --since v1\.3\.0`/);
  await assert.rejects(runQa({ root, since: 'v9.9.9', now: NOW }), /there is no tag or commit "v9\.9\.9" here/);
  await assert.rejects(runQa({ root, since: '--all', now: NOW }), /^Error: "--all" is not a tag or commit$/);
  await assert.rejects(runQa({ root, since: 'v1.0.0', to: true, now: NOW }), /--to needs a tag or commit/);
  g(root, 'tag', 'v1.1.0');
  await assert.rejects(runQa({ root, since: 'v1.1.0', version: '1.2.0', now: NOW }), /nothing was merged between v1\.1\.0 and HEAD/);
  await assert.rejects(runQa({ root, since: 'v1.1.0', to: 'v1.0.0', version: '1.2.0', now: NOW }), /v1\.1\.0 is not an earlier commit of v1\.0\.0/);
  await runQa({ root, since: 'v1.0.0', now: NOW });
  await assert.rejects(runQa({ root, since: 'v1.0.0', now: NOW }), /qa\.md already exists, and rewriting it would lose its ticks: use --force/);
  const again = await runQa({ root, since: 'v1.0.0', force: true, now: NOW });
  assert.ok(again.written);
});

test('the version comes from --version, or from package.json when it is past the tag', () => {
  const root = fixture();
  assert.equal(resolveVersion(root, 'v1.0.0'), '1.1.0');
  assert.equal(resolveVersion(root, 'v1.0.0', '2.0.0-rc.1'), '2.0.0-rc.1');
  assert.throws(() => resolveVersion(root, 'v1.1.0'), /package\.json still says 1\.1\.0, the version of v1\.1\.0: give the new version with --version/);
  assert.throws(() => resolveVersion(root, 'v1.0.0', '../../etc'), /is not a version/);
  assert.throws(() => resolveVersion(root, 'v1.0.0', 'a/b'), /is not a version/);
  assert.throws(() => resolveVersion(root, 'v1.0.0', true), /--version needs a value/);
  writeFileSync(join(root, 'package.json'), '{}');
  assert.throws(() => resolveVersion(root, 'v1.0.0'), /give the version this checklist is for/);
});

test('test steps are read from the heading that starts them, and kept safe in the checklist', () => {
  assert.equal(testSteps(''), null);
  assert.equal(testSteps('## Summary\nDid things.'), null);
  assert.equal(testSteps('## Testing\n\n## Next'), null, 'an empty section is no steps');
  assert.deepEqual(testSteps('**How to test:**\n- run it\n**Risk**\nlow'), ['- run it']);
  assert.deepEqual(testSteps('## How to test this?\n1. a\n### Edge cases\n2. b\n## Other\nc'), ['1. a', '**Edge cases**', '2. b'], 'a deeper heading stays in, as bold');
  assert.deepEqual(testSteps('## Test plan\n<!-- describe how -->\n- [X] unit\n'), ['- [ ] unit'], 'template comments go, ticks are cleared');
  assert.deepEqual(testSteps('## QA\n```\n# not a heading\n```\n## End'), ['```', '# not a heading', '```']);
  const open = testSteps('## QA\n```sh\nrun\n');
  assert.equal(open.at(-1), '```', 'an open code block is closed');
  const long = testSteps(`## QA\n${Array.from({ length: 60 }, (_, i) => `${i + 1}. step`).join('\n')}`);
  assert.equal(long.length, 26);
  assert.match(long.at(-1), /the rest is in the pull request/);
  assert.deepEqual(testSteps('## QA\nok\u0007\u001b[31m'), ['ok[31m'], 'control characters are dropped');
});

test('pull request numbers are read from merge and squash commits only', () => {
  assert.deepEqual(prFromCommit('Merge pull request #7 from a/b', 'Title here\n\nbody'), { number: 7, title: 'Title here', body: '\nbody' });
  assert.deepEqual(prFromCommit('Fix it (#8)', 'b'), { number: 8, title: 'Fix it', body: 'b' });
  assert.equal(prFromCommit('Fixes #8 in the parser'), null);
  assert.equal(prFromCommit('(#8)'), null);
  assert.equal(prFromCommit("Merge branch 'main' into x"), null);
});

test('the CLI writes the checklist, prints it with --dry-run and explains a refusal', () => {
  const root = fixture();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: '' } });
  const dry = run('qa', '--since', 'v1.0.0', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^# QA checklist: 1\.1\.0/);
  const ok = run('qa', '--since', 'v1.0.0', '--version', '1.1.0-rc.1');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /wrote \.sureship\/releases\/1\.1\.0-rc\.1\/qa\.md with 3 pull requests and 1 commit pushed without one/);
  assert.match(ok.stdout, /2 of them give no test steps/);
  assert.match(ok.stdout, /Read from git only/);
  const json = JSON.parse(run('qa', '--since', 'v1.0.0', '--dry-run', '--json').stdout);
  assert.equal(json.written, false);
  assert.equal(json.release.prs.length, 3);
  const bad = run('qa', '--since', 'v1.0.0', '--version', '1.1.0-rc.1');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /already exists/);
  assert.match(run('qa', '--since', 'v1.0.0', '--version').stderr, /--version needs a value/);
  assert.match(run('qa', '--since', 'v1.0.0', '--to', '--dry-run').stderr, /--to needs a tag or commit/);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+/, "sureship's own version still prints");
});

test('a commit message cannot smuggle arguments into git, and odd paths keep their names', async () => {
  const root = fixture();
  put(root, 'docs/z\n## Injected <img src=x>.md');
  g(root, 'commit', '-qm', 'Odd name (#19)');
  const out = join(root, 'PWNED');
  put(root, 'src/ui/café.js');
  g(root, 'commit', '-qm', 'Accents (#20)', '-m', `body\x1e--output=${out}\x1fx\x1e--output=${out}`);
  const r = await collectRelease({ root, since: 'v1.0.0', version: '1.1.0', now: NOW });
  assert.ok(!existsSync(out) && !existsSync(`${out}^1`), 'git wrote nothing');
  const p20 = r.prs.find((p) => p.number === 20);
  assert.deepEqual(p20.files, ['src/ui/café.js']);
  assert.equal(p20.area, 'ui', 'a non-ASCII path is read as it is, not quoted');
  const text = renderChecklist(r);
  assert.doesNotMatch(text, /^## Injected/m, 'a newline in a path cannot start a heading');
  assert.doesNotMatch(text.replace(/`[^`\n]*`/g, ''), /<img/, 'a path is shown only inside a code span, where Markdown shows HTML as text');
});

test('a release branch merged back brings nothing, and a change reverted in the release says so', async () => {
  const root = fixture();
  g(root, 'checkout', '-qb', 'release-1.0', 'v1.0.0');
  put(root, 'hot.js');
  g(root, 'commit', '-qm', 'hotfix');
  g(root, 'tag', 'v1.0.1');
  g(root, 'checkout', '-q', 'main');
  g(root, 'merge', '-q', '--no-ff', 'release-1.0', '-m', "Merge branch 'release-1.0'");
  const twelve = g(root, 'log', '--format=%H', '-1', '-F', '--grep=(#12)');
  g(root, 'revert', '--no-edit', twelve);
  g(root, 'commit', '--amend', '-qm', `Revert "Show dates in the user's locale (#12)" (#21)`, '-m', `This reverts commit ${twelve}.`);
  const r = await collectRelease({ root, since: 'v1.0.1', version: '1.1.0', now: NOW });
  assert.ok(!r.direct.some((d) => /Merge branch/.test(d.subject)), 'the merge of an already released branch is skipped');
  assert.equal(r.prs.find((p) => p.number === 12).revertedBy, '#21');
  const text = renderChecklist(r);
  assert.match(text, /#12 Show dates[^\n]*\n  - Changed: [^\n]*\n  - Reverted in this release by #21: check that the change is gone\.\n/);
  assert.doesNotMatch(text, /Set the language to French/, 'a reverted change has nothing else to test');
});

test('a "(#N)" for a pull request that did not merge in this release is a commit on its own', async () => {
  const root = fixture();
  const gh = {
    repo: 'o/r',
    async commitPulls() { return []; },
    async getPR(n) {
      // #12 merged elsewhere and was cherry-picked here; #13 merged here; #14 never merged
      return { number: n, title: `Live ${n}`, body: '', merged: n !== 14, mergeCommitSha: n === 13 ? g(root, 'log', '--format=%H', '-1', '-F', '--grep=#13') : 'f'.repeat(40) };
    },
  };
  const r = await collectRelease({ root, gh, since: 'v1.0.0', version: '1.1.0', now: NOW });
  assert.deepEqual(r.prs.map((p) => [p.number, p.pickedFrom]), [[12, true], [13, false]]);
  assert.match(renderChecklist(r), /#12 Live 12\n[\s\S]*?  - Merged on another branch and brought here as a copy of its commits/);
  assert.deepEqual(r.direct.map((d) => d.subject), ['Fix a typo in the readme', 'Tidy the menu (#14)']);
  assert.match(renderChecklist(r), /GitHub ties these commits to no pull request merged here/);
});

test('steps keep their HTML from changing the checklist, and setext headings end a section', () => {
  assert.deepEqual(testSteps('## QA\n<details><summary>x</summary>\n1. a & b\n```\n<kept>\n```\nScreens\n-------\nshot'), [
    '&lt;details&gt;&lt;summary&gt;x&lt;/summary&gt;',
    '1. a &amp; b',
    '```',
    '&lt;kept&gt;',
    '```',
  ]);
  // a fence that only looks closed or open never lets HTML through
  for (const body of ['## QA\n```\n~~~\n```\n<img src=x onerror=alert(1)>', '## QA\n```x`<img src=y>']) {
    assert.ok(!testSteps(body).some((l) => /<img/.test(l)), testSteps(body).join('\n'));
  }
  assert.deepEqual(testSteps('How to test\n===========\n1. go\n\nNext\n====\nno'), ['1. go']);
  assert.equal(testSteps('## Tests\n- unit tests added'), null, 'a list of automated tests is not manual QA');
});

test('suggested steps fill the gaps, marked as suggested, and a bad suggestions file is refused', async () => {
  const root = fixture();
  const dir = join(root, '.sureship/releases/1.1.0');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'suggested.json');
  writeFileSync(file, JSON.stringify({ schema: 'sureship/qa-suggestions@1', by: 'Claude', steps: { 14: ['1. Open the menu.', '2. <b>Close</b> it.'], 12: ['ignored: the author wrote steps'] } }));
  const { text } = await runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW });
  assert.match(text, /#14 Tidy the menu[\s\S]*?  - How to test, suggested from the change, since the commit message gives none:\n\n {4}1\. Open the menu\.\n {4}2\. &lt;b&gt;Close&lt;\/b&gt; it\./);
  assert.doesNotMatch(text, /ignored: the author/);
  writeFileSync(file, JSON.stringify({ schema: 'sureship/qa-suggestions@1', steps: { 99: ['x'] } }));
  await assert.rejects(runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW }), /suggested\.json has steps for #99, which isn't in this release/);
  writeFileSync(file, JSON.stringify({ schema: 'sureship/qa-suggestions@1', steps: { abc: ['x'] } }));
  await assert.rejects(runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW }), /"abc" is not a pull request number/);
  writeFileSync(file, JSON.stringify({ steps: {} }));
  await assert.rejects(runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW }), /schema/);
  writeFileSync(file, '{');
  await assert.rejects(runQa({ root, since: 'v1.0.0', dryRun: true, now: NOW }), /is not valid JSON/);
});

test('GitHub.commitPulls reads the pull requests GitHub ties to a commit', async () => {
  const seen = [];
  const fetch = async (url) => {
    seen.push(new URL(url).pathname);
    const body = [{ number: 5, title: 'T', merged_at: '2026-12-01T00:00:00Z', base: { ref: 'main' }, user: { login: 'a' }, merge_commit_sha: 'c'.repeat(40) }, { number: 6, title: 'U', merged_at: null, base: { ref: 'main' } }];
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: new Map() };
  };
  const list = await new GitHub({ token: 't', repo: 'o/r', fetch }).commitPulls('a'.repeat(40));
  assert.deepEqual(seen, [`/repos/o/r/commits/${'a'.repeat(40)}/pulls`]);
  assert.deepEqual(list.map((p) => [p.number, p.mergedAt, p.baseRef, p.mergeCommitSha]), [[5, '2026-12-01T00:00:00Z', 'main', 'c'.repeat(40)], [6, null, 'main', null]]);
});

test('a revert merged with a merge commit is found from the pull request title', async () => {
  const root = fixture();
  const fourteen = g(root, 'log', '--format=%H', '-1', '-F', '--grep=(#14)').trim();
  g(root, 'checkout', '-qb', 'revert-14');
  g(root, 'revert', '--no-edit', fourteen);
  g(root, 'checkout', '-q', 'main');
  g(root, 'merge', '-q', '--no-ff', 'revert-14', '-m', 'Merge pull request #22 from someone/revert-14', '-m', 'Revert "Tidy the menu (#14)"');
  const r = await collectRelease({ root, since: 'v1.0.0', version: '1.1.0', now: NOW });
  assert.equal(r.prs.find((p) => p.number === 14).revertedBy, '#22');
});
