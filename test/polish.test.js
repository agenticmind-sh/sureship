// M15, polish: screen work with before and after screenshots, checked against the brand rules.
// The shots are recorded with the commit they show and their git blob, so a later swap or a
// shot of the wrong code is refused; the colours and fonts the change adds are checked against
// the Brand section of the confirmed house rules on the base, by `polish check`, by `fix open`
// and by the required check on GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  brandOf, coloursIn, fontsIn, brandCheck, addedLines, addedInDiff, imageType, shotProblems, styled, parseScreen,
  polishOfPull, shotsSchema, polishCheckSchema, shotPath,
} from '../src/polish.js';
import { runPolishStart, runPolishShot, runPolishCheck, runPolishScreens } from '../src/commands/polish.js';
import { runBuildOpen } from '../src/commands/build.js';
import { loadWork } from '../src/work.js';
import { evaluate } from '../src/gate.js';
import { validate } from '../src/schema.js';
import { confirmRulesText, renderRulesFile } from '../src/rules.js';
import { config as testConfig, REPO, signed, verdict } from './helpers.js';
import { buildReady, git, commitAll, ENV, NOW } from './work-fixture.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CONFIG = testConfig();

const BRAND = '- Colours: `ink` #0F172A; `green` #16A34A; `paper` rgb(248, 250, 252)\n- Logo files: `public/logo.svg`\n- Fonts: Inter, Space Grotesk (font files in public/fonts/)';

function rulesWith(brand) {
  const bodies = {
    Stack: '- TypeScript on Node.js 22',
    Naming: 'Files in kebab-case.',
    Folders: 'src/ for code; test/ for tests.',
    Migrations: 'None.',
    Brand: brand,
    'Off-limits': '- Secrets and .env files',
  };
  return confirmRulesText(renderRulesFile(bodies, '## Rules\n'), { by: 'Ana', date: '2026-12-15' });
}

/** A tiny image file of a type, different per seed. */
function image(dir, name, seed, type = 'png') {
  const head = type === 'png'
    ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    : type === 'jpeg' ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]) : Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
  const file = join(dir, name);
  writeFileSync(file, Buffer.concat([head, Buffer.from(`image ${seed} `.repeat(8))]));
  return file;
}

/** A project with branded, confirmed house rules and a stylesheet, on main. */
async function branded() {
  const { root } = await buildReady({ spec: false });
  writeFileSync(join(root, '.sureship/rules.md'), rulesWith(BRAND));
  mkdirSync(join(root, 'src/ui'), { recursive: true });
  writeFileSync(join(root, 'src/ui/cart.css'), '.cart {\n  color: #0f172a;\n}\n');
  commitAll(root, 'brand');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const shots = mkdtempSync(join(tmpdir(), 'sureship-shots-'));
  return { root, shots };
}

function pushes() {
  return (root, branch) => git(root, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
}

class FakeGitHub {
  constructor() {
    this.repo = REPO;
    this.opened = [];
  }
  async repoInfo() {
    return { default_branch: 'main', full_name: REPO };
  }
  async listOpenPulls() {
    return [];
  }
  async findOpenPull(branch) {
    return this.opened.find((p) => p.head === branch) ?? null;
  }
  async createPull(p) {
    const pr = { ...p, number: 40 + this.opened.length, url: `https://github.com/${REPO}/pull/${40 + this.opened.length}` };
    this.opened.push(pr);
    return pr;
  }
}

/** GitHub as the required check reads it, backed by the test repository. */
class RepoGitHub {
  constructor(root, pr) {
    this.root = root;
    this.repo = REPO;
    this.pr = pr;
  }
  async getFile(path, ref) {
    try {
      return execFileSync('git', ['show', `${ref}:${path}`], { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  }
  async listTree(ref) {
    const rows = git(this.root, 'ls-tree', '-r', ref).split('\n').filter(Boolean).map((l) => l.split(/\s+/));
    return { paths: rows.map((r) => r[3]), shas: Object.fromEntries(rows.map((r) => [r[3], r[2]])), truncated: false };
  }
  async mergeBase(base, head) {
    return git(this.root, 'merge-base', base, head);
  }
  async changedBetween(base, head) {
    let status = 'diverged';
    const ok = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: this.root }).status === 0;
    if (git(this.root, 'rev-parse', base) === git(this.root, 'rev-parse', head)) status = 'identical';
    else if (ok(base, head)) status = 'ahead';
    else if (ok(head, base)) status = 'behind';
    const commits = status === 'ahead' ? git(this.root, 'rev-list', '--reverse', `${base}..${head}`).split('\n').filter(Boolean) : [];
    return { status, files: git(this.root, 'diff', '--name-only', `${base}...${head}`).split('\n').filter(Boolean), commits };
  }
  async pullCommits() {
    const p = this.pr ?? null;
    const head = p?.headSha;
    const fork = git(this.root, 'merge-base', p.baseRef, head);
    return git(this.root, 'rev-list', '--reverse', '--parents', `${fork}..${head}`).split('\n').filter(Boolean).map((l) => {
      const [sha, ...parents] = l.split(' ');
      return { sha, parents };
    });
  }
  async listDir(path, ref) {
    const out = spawnSync('git', ['ls-tree', `${ref}:${path}`], { cwd: this.root, encoding: 'utf8' });
    if (out.status !== 0) return null;
    return out.stdout.split('\n').filter(Boolean).map((l) => {
      const [, type, sha, name] = l.split(/\s+/);
      return { path: `${path}/${name}`, type: type === 'blob' ? 'file' : 'dir', sha };
    });
  }
  async listPatches() {
    const fork = await this.mergeBase(this.pr.baseRef, this.pr.headSha);
    const files = git(this.root, 'diff', '--name-only', fork, this.pr.headSha).split('\n').filter(Boolean);
    return files.map((file) => ({ file, status: 'modified', patch: git(this.root, 'diff', '-U3', fork, this.pr.headSha, '--', file).replace(/^[\s\S]*?(?=^@@)/m, '') }));
  }
}

// ---- the brand, as text ----------------------------------------------------------------------

test('the Brand section gives the colours and fonts the screens are checked against', () => {
  const b = brandOf(rulesWith(BRAND));
  assert.equal(b.none, false);
  assert.deepEqual(b.colours, [[15, 23, 42], [22, 163, 74], [248, 250, 252]]);
  assert.deepEqual(b.fonts, ['inter', 'space grotesk']);
  const none = brandOf(rulesWith('None yet. Make one with a design tool, then record its colours, logo files and fonts here.'));
  assert.equal(none.none, true);
  const noFonts = brandOf(rulesWith('- Colours: #fff000'));
  assert.equal(noFonts.fonts, null);
  assert.deepEqual(noFonts.colours, [[255, 240, 0]]);
});

test('colours and fonts are read from a line the way a stylesheet or a component writes them', () => {
  assert.deepEqual(coloursIn('color: #16a34a; border: 1px solid #FFF;').map((c) => c.rgb), [[22, 163, 74], [255, 255, 255]]);
  assert.deepEqual(coloursIn('background: rgba(15, 23, 42, 0.5)').map((c) => c.rgb), [[15, 23, 42]]);
  assert.deepEqual(coloursIn('fill: rgb(22 163 74 / 40%)').map((c) => c.rgb), [[22, 163, 74]]);
  assert.deepEqual(coloursIn('color: hsl(0, 100%, 50%)').map((c) => c.rgb), [[255, 0, 0]]);
  assert.deepEqual(coloursIn('<div className="bg-[#16a34a80]">').map((c) => c.rgb), [[22, 163, 74]], 'alpha is ignored');
  assert.deepEqual(coloursIn('<a href="#bad">jump</a> &#123; url(#add)'), [], 'a link fragment and an entity are not colours');
  assert.deepEqual(coloursIn('#add, #face {', { css: true }), [], 'an id selector is not a colour');
  assert.deepEqual(fontsIn("font-family: 'Comic Sans MS', Inter, sans-serif;").map((f) => f.value), ['Comic Sans MS']);
  assert.deepEqual(fontsIn("fontFamily: ['Space Grotesk', 'sans-serif']").map((f) => f.value), ['Space Grotesk']);
  assert.deepEqual(fontsIn('<p class="font-[Papyrus]">').map((f) => f.value), ['Papyrus']);
  assert.deepEqual(fontsIn('font-family: var(--font-body);'), []);
  assert.ok(styled('src/ui/cart.css') && styled('app/page.tsx') && !styled('test/cart.test.js') && !styled('dist/app.min.css') && !styled('README.md'));
  assert.deepEqual(parseScreen('checkout=/cart?step=2'), { id: 'checkout', where: '/cart?step=2' });
  assert.throws(() => parseScreen('Check Out'), /lower-case letters/);
});

test('the brand check passes brand colours and fonts, and refuses others unless the line says why', () => {
  const brand = brandOf(rulesWith(BRAND));
  const lines = [
    { file: 'src/a.css', line: 1, text: 'color: #0F172A; background: rgba(22,163,74,.1); border-color: #000;' },
    { file: 'src/a.css', line: 2, text: "font-family: 'Inter Variable', sans-serif;" },
    { file: 'src/b.tsx', line: 9, text: '<div style={{ color: "#ff00aa" }}>' },
    { file: 'src/b.tsx', line: 10, text: 'fontFamily: "Papyrus"' },
    { file: 'src/c.css', line: 3, text: 'outline: 2px solid #e11d48; /* sureship-brand-ok: the error state the design kit names */' },
    { file: 'test/b.test.tsx', line: 1, text: 'color: "#123456"' },
  ];
  const r = brandCheck(brand, lines);
  assert.deepEqual(r.findings.map((f) => `${f.kind} ${f.value} ${f.file}:${f.line} ${f.accepted ?? '-'}`), [
    'colour #ff00aa src/b.tsx:9 -',
    'font Papyrus src/b.tsx:10 -',
    'colour #e11d48 src/c.css:3 the error state the design kit names',
  ]);
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0], /off-brand colour #ff00aa at src\/b\.tsx:9: the Brand section of the house rules doesn't have it/);
  assert.match(r.notes.join('\n'), /off-brand colour #e11d48 at src\/c\.css:3 is marked sureship-brand-ok: the error state the design kit names/);
  // no brand yet: nothing to check against, said so
  const none = brandCheck(brandOf(rulesWith('None yet.')), lines);
  assert.deepEqual(none.problems, []);
  assert.match(none.notes[0], /no brand yet/);
});

test('added lines are read from a diff with their new line numbers', () => {
  const patch = '@@ -1,3 +1,4 @@\n .a {\n-  color: red;\n+  color: #16a34a;\n+  margin: 0;\n }\n@@ -10 +11 @@\n-x\n+y';
  assert.deepEqual(addedLines('s.css', patch), [{ file: 's.css', line: 2, text: '  color: #16a34a;' }, { file: 's.css', line: 3, text: '  margin: 0;' }, { file: 's.css', line: 11, text: 'y' }]);
  const diff = `diff --git a/x.css b/x.css\nindex 1..2 100644\n--- a/x.css\n+++ b/x.css\n${patch}\ndiff --git a/gone.css b/gone.css\n--- a/gone.css\n+++ /dev/null\n@@ -1 +0,0 @@\n-a`;
  assert.equal(addedInDiff(diff).length, 3);
  assert.equal(imageType(Buffer.from('not an image at all')), null);
});

test('shots are checked: both for every screen, the recorded image, and not the same twice', () => {
  const polish = { screens: [{ id: 'cart', where: '/cart' }] };
  const shot = (when, blob) => ({ screen: 'cart', when, file: shotPath('p', 'cart', when, 'png'), blob, bytes: 10, type: 'png', sha: 'c'.repeat(40), at: 'now', by: null });
  const at = (map) => (p) => map[p] ?? null;
  const b = shot('before', '1'.repeat(40));
  const a = shot('after', '2'.repeat(40));
  assert.match(shotProblems({ slug: 'p', polish, shots: [b], blobAt: at({ [b.file]: b.blob }) }).problems[0], /screen "cart" has no after shot/);
  assert.deepEqual(shotProblems({ slug: 'p', polish, shots: [b, a], blobAt: at({ [b.file]: b.blob, [a.file]: a.blob }) }).problems, []);
  assert.match(shotProblems({ slug: 'p', polish, shots: [b, a], blobAt: at({ [b.file]: b.blob, [a.file]: '3'.repeat(40) }) }).problems[0], /isn't the after shot that was recorded/);
  assert.match(shotProblems({ slug: 'p', polish, shots: [b, a], blobAt: at({ [b.file]: b.blob }) }).problems[0], /isn't in the pull request's head/);
  const same = shot('after', b.blob);
  assert.match(shotProblems({ slug: 'p', polish, shots: [b, same], blobAt: at({ [b.file]: b.blob, [same.file]: b.blob }) }).problems[0], /same image/);
  assert.match(shotProblems({ slug: 'p', polish: { screens: [] }, shots: [], blobAt: at({}) }).problems[0], /names no screens/);
  const moved = { ...a, file: '.sureship/work/p/elsewhere.png' };
  assert.match(shotProblems({ slug: 'p', polish, shots: [b, moved], blobAt: at({ [b.file]: b.blob, [moved.file]: moved.blob }) }).problems[0], /not in \.sureship\/work\/p\/shots\//);
});

// ---- the commands, in a repository ----------------------------------------------------------

test('polish: start names the screens, shots are refused for the wrong code, and the check reads the brand', async () => {
  const { root, shots } = await branded();
  await assert.rejects(runPolishStart(root, { slug: 'cart', screens: [] }), /name each screen/);
  const s = await runPolishStart(root, { slug: 'cart-colours', title: 'Cart colours', screens: ['cart=/cart'], config: CONFIG, now: NOW });
  assert.equal(s.ok, true, s.problems.join('\n'));
  const wt = s.worktree;
  assert.deepEqual(loadWork(wt, 'cart-colours').polish, { screens: [{ id: 'cart', where: '/cart' }] });
  assert.equal(git(wt, 'status', '--porcelain'), '');

  // an after shot before any change, a screen it doesn't name, a file that isn't an image
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'a.png', 1) }), /doesn't change any code yet/);
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'home', when: 'before', image: image(shots, 'a.png', 1) }), /doesn't name screen "home"/);
  writeFileSync(join(shots, 'notes.txt'), 'hello there, not an image');
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: join(shots, 'notes.txt') }), /isn't a PNG, JPEG or WebP/);
  assert.throws(() => runPolishShot(root, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'a.png', 1) }), /no work item "cart-colours" here/);

  // a before shot of uncommitted changes is refused; of the base's code it is recorded and committed
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1) }), /aren't committed/);
  git(wt, 'checkout', '--', 'src/ui/cart.css');
  const before = runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), now: NOW });
  assert.equal(before.file, '.sureship/work/cart-colours/shots/cart-before.png');
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'Record the before shot of cart in cart-colours');
  const data = JSON.parse(readFileSync(join(wt, '.sureship/work/cart-colours/shots.json'), 'utf8'));
  assert.deepEqual(validate(data, shotsSchema), []);
  assert.equal(data.shots[0].blob, git(wt, 'rev-parse', `HEAD:${before.file}`));

  // the change brings an off-brand colour; an after shot of uncommitted code is refused
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n  font-family: Inter, sans-serif;\n}\n');
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'c.png', 2) }), /commit the change, then take the after shot/);
  commitAll(wt, 'pink cart');
  // a before shot once the code has changed: only --at the base's code
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1) }), /record it with --at/);
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), at: 'HEAD' }), /already changes code/);
  assert.throws(() => runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), at: 'HEAD~4' }), /older than where the branch left/);
  const fork = git(wt, 'merge-base', 'origin/main', 'HEAD');
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b2.jpg', 1, 'jpeg'), at: fork, now: NOW });
  assert.ok(!git(wt, 'ls-files').includes('cart-before.png'), 'the old before shot of another type is removed');

  let c = runPolishCheck(wt, { slug: 'cart-colours' });
  assert.equal(c.ok, false);
  assert.match(c.problems.join('\n'), /screen "cart" has no after shot/);
  // the same image as before is refused
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'same.jpg', 1, 'jpeg'), now: NOW });
  c = runPolishCheck(wt, { slug: 'cart-colours' });
  assert.match(c.problems.join('\n'), /same image/);
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'c.png', 2), now: NOW });
  c = runPolishCheck(wt, { slug: 'cart-colours' });
  assert.deepEqual(validate(c, polishCheckSchema), []);
  assert.deepEqual(c.problems.map((p) => p.split(':').slice(0, 2).join(':')), ['off-brand colour #ff00aa at src/ui/cart.css:2']);

  // fix open refuses while the check does, before anything is pushed
  const gh = new FakeGitHub();
  const refused = await runBuildOpen(wt, { slug: 'cart-colours', gh, config: CONFIG, env: ENV, push: pushes() });
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join('\n'), /^polish: off-brand colour #ff00aa/m);
  assert.equal(gh.opened.length, 0);

  // a brand colour: the code changed after the after shot, so it is taken again
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #16a34a;\n  font-family: Inter, sans-serif;\n}\n');
  commitAll(wt, 'green cart');
  c = runPolishCheck(wt, { slug: 'cart-colours' });
  assert.match(c.problems.join('\n'), /the code changed after the after shot of "cart" was taken \(src\/ui\/cart\.css\)/);
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'd.png', 3), now: NOW });
  c = runPolishCheck(wt, { slug: 'cart-colours' });
  assert.equal(c.ok, true, c.problems.join('\n'));

  // a shot swapped after it was recorded
  writeFileSync(join(wt, '.sureship/work/cart-colours/shots/cart-after.png'), readFileSync(image(shots, 'e.png', 9)));
  commitAll(wt, 'swap');
  assert.match(runPolishCheck(wt, { slug: 'cart-colours' }).problems.join('\n'), /isn't the after shot that was recorded/);
  git(wt, 'reset', '-q', '--hard', 'HEAD~1');

  const opened = await runBuildOpen(wt, { slug: 'cart-colours', gh, config: CONFIG, env: ENV, push: pushes() });
  assert.equal(opened.ok, true, opened.problems.join('\n'));
  const body = gh.opened[0].body;
  assert.match(body, /## Screens/);
  assert.match(body, /\| Before \| After \|/);
  assert.match(body, new RegExp(`!\\[cart before\\]\\(https://github\\.com/${REPO}/blob/[0-9a-f]{40}/\\.sureship/work/cart-colours/shots/cart-before\\.jpg\\?raw=true\\)`));
  assert.match(body, /cart-after\.png\?raw=true/);
});

test('polish screens names the screens of a fix that has started, and the house rules must be confirmed', async () => {
  const { root, shots } = await branded();
  const { runFixStart } = await import('../src/commands/build.js');
  const f = await runFixStart(root, { slug: 'tidy', title: 'Tidy', config: CONFIG, now: NOW });
  const wt = f.worktree;
  assert.throws(() => runPolishShot(wt, { slug: 'tidy', screen: 'cart', when: 'before', image: image(shots, 'a.png', 1) }), /names no screens/);
  assert.match(runPolishCheck(wt, { slug: 'tidy' }).problems[0], /names no screens/);
  assert.equal(runPolishScreens(wt, { slug: 'tidy', screens: ['cart'] }).changed, true);
  assert.equal(runPolishScreens(wt, { slug: 'tidy', screens: ['cart'] }).changed, false);
  assert.throws(() => runPolishScreens(wt, { slug: 'tidy', screens: ['cart', 'cart'] }), /named twice/);
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'Name the screens of tidy');

  // unconfirmed house rules on the base: the brand can't be checked
  const other = await branded();
  writeFileSync(join(other.root, '.sureship/rules.md'), readFileSync(join(other.root, '.sureship/rules.md'), 'utf8').replace('#16A34A', '#16A34B'));
  commitAll(other.root, 'edit brand');
  git(other.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const p = await runPolishStart(other.root, { slug: 'p', screens: ['cart'], config: CONFIG, now: NOW });
  assert.match(runPolishCheck(p.worktree, { slug: 'p' }).problems.join('\n'), /house rules on origin\/main aren't filled and confirmed/);
});

// ---- the required check on GitHub -----------------------------------------------------------

async function openedPolish() {
  const { root, shots } = await branded();
  const s = await runPolishStart(root, { slug: 'cart-colours', title: 'Cart colours', screens: ['cart'], config: CONFIG, now: NOW });
  const wt = s.worktree;
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), now: NOW });
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #16a34a;\n}\n');
  commitAll(wt, 'green cart');
  runPolishShot(wt, { slug: 'cart-colours', screen: 'cart', when: 'after', image: image(shots, 'a.png', 2), now: NOW });
  const pr = { number: 41, baseRef: 'main', headRef: 'sureship/cart-colours', headRepo: REPO, headSha: git(wt, 'rev-parse', 'HEAD'), draft: false, labels: [], body: '', author: 'dev' };
  return { root, wt, shots, pr };
}

const factsFor = (pr, polish) => ({ pr, files: ['src/ui/cart.css'], verdict: verdict({ pr: pr.number, headSha: pr.headSha, evidence: [{ gate: 'test', sha: pr.headSha, status: 'pass', required: true, exitCode: 0, durationMs: 1 }] }), reviews: [], polish });

test('the required check reads the shots and the brand on GitHub, and passes a proven polish', async () => {
  const { root, pr } = await openedPolish();
  const gh = new RepoGitHub(root, pr);
  const p = await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css', '.sureship/work/cart-colours/work.json']);
  assert.equal(p.slug, 'cart-colours');
  assert.deepEqual(p.problems, []);
  const g = evaluate(CONFIG, factsFor(pr, p));
  assert.equal(g.ok, true, g.problems.join('\n'));
  // not a polish: nothing to read
  assert.equal(await polishOfPull(gh, CONFIG, { ...pr, headRef: 'feature/x', headRepo: REPO }, ['src/ui/cart.css']), null);
  assert.ok(signed); // the verdict above stands in for a signed one: evaluate gets it already checked
});

test('the required check refuses an off-brand colour, a brand changed in the pull request, and code changed after the shots', async () => {
  const { root, wt, shots, pr } = await openedPolish();
  // an off-brand colour, and the pull request adding it to its own copy of the brand
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  writeFileSync(join(wt, '.sureship/rules.md'), rulesWith(`${BRAND}\n- Accent: #ff00aa`));
  commitAll(wt, 'pink, and the brand says so');
  const head = git(wt, 'rev-parse', 'HEAD');
  let gh = new RepoGitHub(root, { ...pr, headSha: head });
  let p = await polishOfPull(gh, CONFIG, { ...pr, headSha: head }, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /the code changed after the after shot of "cart" was taken \(\.sureship\/rules\.md, src\/ui\/cart\.css\)/);
  assert.match(p.problems.join('\n'), /off-brand colour #ff00aa at src\/ui\/cart\.css:2/, 'the brand comes from the base, not the pull request');
  const g = evaluate(CONFIG, factsFor({ ...pr, headSha: head }, p));
  assert.equal(g.ok, false);
  assert.ok(g.problems.some((x) => x.startsWith('polish: off-brand colour #ff00aa')));

  // the shots record dropped: every screen is missing its shots
  git(wt, 'rm', '-q', '.sureship/work/cart-colours/shots.json');
  commitAll(wt, 'drop shots');
  const h2 = git(wt, 'rev-parse', 'HEAD');
  gh = new RepoGitHub(root, { ...pr, headSha: h2 });
  p = await polishOfPull(gh, CONFIG, { ...pr, headSha: h2 }, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /screen "cart" has no before shot/);
  // GitHub leaving a big diff out is refused, never passed
  gh.listPatches = async () => [{ file: 'src/ui/cart.css', status: 'modified', patch: null }];
  p = await polishOfPull(gh, CONFIG, { ...pr, headSha: h2 }, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /GitHub didn't show the change to src\/ui\/cart\.css/);
  assert.ok(shots);
});

test('polish through the CLI: help, a refusal with JSON, and repeated --screen', async () => {
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /sureship polish shot <name> <screen> --before\|--after <image>/);
  const { root, shots } = await branded();
  const run = (cwd, ...a) => spawnSync(process.execPath, [BIN, ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...ENV } });
  const started = run(root, 'polish', 'start', 'two', '--screen', 'cart=/cart', '--screen', 'home', '--json');
  assert.equal(started.status, 0, started.stderr);
  const r = JSON.parse(started.stdout);
  assert.deepEqual(r.screens.map((s) => s.id), ['cart', 'home']);
  const check = run(r.worktree, 'polish', 'check', 'two', '--json');
  assert.equal(check.status, 1);
  assert.equal(JSON.parse(check.stdout).problems.filter((p) => /has no before shot/.test(p)).length, 2);
  const shot = run(r.worktree, 'polish', 'shot', 'two', 'home', '--before', image(shots, 'h.png', 4));
  assert.equal(shot.status, 0, shot.stderr);
  assert.match(shot.stdout, /recorded the before shot of home/);
  const both = run(r.worktree, 'polish', 'shot', 'two', 'home', '--before', '--after', image(shots, 'h.png', 4));
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /--before <image> or --after <image>/);
});

test('a polish GitHub won\'t let the check read fails the check, never passes it', async () => {
  const { polishFacts } = await import('../src/github.js');
  const { root, pr } = await openedPolish();
  const gh = new RepoGitHub(root, pr);
  gh.listDir = async () => {
    throw new Error('HTTP 502');
  };
  const p = await polishFacts(gh, CONFIG, pr, ['src/ui/cart.css']);
  assert.match(p.problems[0], /couldn't read the screens and shots of this pull request: HTTP 502/);
  const g = evaluate(CONFIG, factsFor(pr, p));
  assert.equal(g.ok, false);
  assert.ok(g.problems.some((x) => /^polish: couldn't read the screens/.test(x)));
});

// ---- review findings: the deploy check, detection, the review context, the brand reader ---------

test('the deploy check passes a proven polish after main moved on, and reads a brand that landed there', async () => {
  const { root, wt, pr } = await openedPolish();
  // other work lands on main, and the brand gains an accent in a pull request of its own
  writeFileSync(join(root, 'README.md'), 'more\n');
  writeFileSync(join(root, '.sureship/rules.md'), rulesWith(`${BRAND}\n- Accent: #ff00aa`));
  commitAll(root, 'other work, and an accent');
  const tip = git(root, 'rev-parse', 'HEAD');
  const gh = new RepoGitHub(root, pr);
  assert.deepEqual((await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css'], { base: tip })).problems, []);
  // the accent counts once it is on the base, without the branch catching up
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  commitAll(wt, 'accent cart');
  const head = git(wt, 'rev-parse', 'HEAD');
  const p = await polishOfPull(new RepoGitHub(root, { ...pr, headSha: head }), CONFIG, { ...pr, headSha: head }, ['src/ui/cart.css'], { base: tip });
  assert.ok(!p.problems.some((x) => /off-brand/.test(x)), p.problems.join('\n'));
  assert.match(p.problems.join('\n'), /the code changed after the after shot/);
});

test('the required check refuses a before shot of changed or older code, an unknown fork and unconfirmed rules', async () => {
  const { root, wt, pr } = await openedPolish();
  const file = join(wt, '.sureship/work/cart-colours/shots.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const edit = (sha) => {
    const d = structuredClone(data);
    d.shots.find((s) => s.when === 'before').sha = sha;
    writeFileSync(file, JSON.stringify(d, null, 2) + '\n');
    commitAll(wt, `before at ${sha.slice(0, 7)}`);
    return { ...pr, headSha: git(wt, 'rev-parse', 'HEAD') };
  };
  // the before shot pointed at the commit that changed the code
  let p2 = edit(git(wt, 'rev-parse', 'HEAD~1'));
  let p = await polishOfPull(new RepoGitHub(root, p2), CONFIG, p2, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /the before shot of "cart" shows changed code \(src\/ui\/cart\.css\)/);
  // ... or at a commit older than where the branch left main
  p2 = edit(git(root, 'rev-parse', 'HEAD~1'));
  p = await polishOfPull(new RepoGitHub(root, p2), CONFIG, p2, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /the before shot of "cart" was taken at [0-9a-f]{7}, which isn't on top of where the branch left main/);
  // GitHub can't say where the branch left: refused, not passed
  const gh = new RepoGitHub(root, pr);
  gh.mergeBase = async () => null;
  gh.listPatches = async () => [];
  assert.match((await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css'])).problems.join('\n'), /couldn't find where this branch left main/);
  // unconfirmed house rules on the base
  writeFileSync(join(root, '.sureship/rules.md'), readFileSync(join(root, '.sureship/rules.md'), 'utf8').replace('#16A34A', '#16A34B'));
  commitAll(root, 'edit the brand without confirming');
  p = await polishOfPull(new RepoGitHub(root, pr), CONFIG, pr, ['src/ui/cart.css']);
  assert.match(p.problems.join('\n'), /the house rules on main aren't filled and confirmed/);
});

test('screen work stays screen work: a broken work.json, dropped screens or two polish items are refused', async () => {
  const { root, wt, pr } = await openedPolish();
  const item = '.sureship/work/cart-colours';
  const at = async (label, change) => {
    change();
    commitAll(wt, label);
    const p2 = { ...pr, headSha: git(wt, 'rev-parse', 'HEAD') };
    return polishOfPull(new RepoGitHub(root, p2), CONFIG, p2, ['src/ui/cart.css']);
  };
  const work = JSON.parse(readFileSync(join(wt, item, 'work.json'), 'utf8'));
  let p = await at('break work.json', () => writeFileSync(join(wt, item, 'work.json'), '{ not json'));
  assert.ok(p, 'a broken work.json is not "not a polish"');
  assert.match(p.problems[0], /work\.json isn't JSON/);
  const { polish, ...without } = work;
  assert.ok(polish);
  p = await at('drop the screens', () => writeFileSync(join(wt, item, 'work.json'), JSON.stringify(without, null, 2) + '\n'));
  assert.match(p.problems[0], /shots\.json records shots, but .*work\.json names no screens/);
  p = await at('drop the shots too', () => git(wt, 'rm', '-q', '-r', `${item}/shots.json`, `${item}/shots`));
  assert.match(p.problems[0], /this branch named screens for cart at [0-9a-f]{7}, but .*no longer names them/);
  // a plain fix on its own branch is not screen work
  const { runFixStart } = await import('../src/commands/build.js');
  const f = await runFixStart(root, { slug: 'tidy', title: 'Tidy', config: CONFIG, now: NOW });
  writeFileSync(join(f.worktree, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  commitAll(f.worktree, 'pink');
  const plain = { ...pr, headRef: 'sureship/tidy', headSha: git(f.worktree, 'rev-parse', 'HEAD') };
  assert.equal(await polishOfPull(new RepoGitHub(root, plain), CONFIG, plain, ['src/ui/cart.css']), null);
  // two polish items in one pull request
  const two = await openedPolish();
  const other = JSON.parse(readFileSync(join(two.wt, item, 'work.json'), 'utf8'));
  mkdirSync(join(two.wt, '.sureship/work/second'), { recursive: true });
  writeFileSync(join(two.wt, '.sureship/work/second/work.json'), JSON.stringify({ ...other, slug: 'second', pr: 41 }, null, 2) + '\n');
  commitAll(two.wt, 'second item');
  const p3 = { ...two.pr, headSha: git(two.wt, 'rev-parse', 'HEAD') };
  p = await polishOfPull(new RepoGitHub(two.root, p3), CONFIG, p3, ['.sureship/work/second/work.json']);
  assert.match(p.problems[0], /more than one polish item/);
});

test('the review gets a command only for a shot recorded where it belongs, and the shots format says where that is', async () => {
  const { reviewShots } = await import('../src/polish.js');
  const sha = 'a'.repeat(40);
  const good = { screen: 'cart', when: 'after', file: shotPath('p', 'cart', 'after', 'png'), blob: 'b'.repeat(40), bytes: 1, type: 'png', sha, at: 'now', by: null };
  const evil = { ...good, file: 'x; touch /tmp/pwned #' };
  assert.deepEqual(reviewShots('p', [good, evil], sha).map((x) => x.show), [`git show ${sha}:.sureship/work/p/shots/cart-after.png > cart-after.png`, null]);
  assert.match(validate({ schema: 'sureship/shots@1', shots: [evil] }, shotsSchema).join('\n'), /file/);
  assert.deepEqual(validate({ schema: 'sureship/shots@1', shots: [good] }, shotsSchema), []);
});

test('the brand reader takes the ways people write a brand and a stylesheet', async () => {
  const { unquotePath } = await import('../src/polish.js');
  assert.deepEqual(brandOf(rulesWith('- Colours: #0F172A\n- **Fonts:** Inter, Space Grotesk')).fonts, ['inter', 'space grotesk']);
  assert.deepEqual(brandOf(rulesWith('- Colours: #0F172A\n- Typography: Inter')).fonts, ['inter']);
  assert.deepEqual(brandOf(rulesWith('- Colours: #0F172A\n- Font family: *Inter*')).fonts, ['inter']);
  // a value that goes on to the next line is read; a selector isn't
  assert.deepEqual(coloursIn('  box-shadow: 0 1px 2px #ff0000,', { css: true }).map((c) => c.value), ['#ff0000']);
  assert.deepEqual(coloursIn("  'accent': #ff0000,", { css: true }).map((c) => c.value), ['#ff0000']);
  assert.deepEqual(coloursIn('a:hover, #add {', { css: true }), []);
  // a script's comment shows no colour
  assert.deepEqual(coloursIn('const x = 1; // fixes #123', { script: 'code' }), []);
  assert.deepEqual(coloursIn("const c = '#123'; // brand", { script: 'code' }).map((c) => c.value), ['#123']);
  assert.equal(unquotePath('"b/src/caf\\303\\251.css"'), 'b/src/café.css');
  const brand = brandOf(rulesWith(BRAND));
  // a reason of a few words, not a stray mark
  const r = brandCheck(brand, [{ file: 'src/a.css', line: 1, text: 'color: #ff0000; /* sureship-brand-ok: } */' }]);
  assert.match(r.problems[0], /marked sureship-brand-ok without a reason/);
  assert.deepEqual(brandCheck(brand, [{ file: 'src/a.css', line: 1, text: 'color: #ff0000; /* sureship-brand-ok: the error state */' }]).problems, []);
});

test('a moved stylesheet adds nothing, a shot saved in the checkout is no change, and screens have their own shots', async () => {
  const { root, shots } = await branded();
  // the base already has an old off-brand colour; the polish only moves that file
  writeFileSync(join(root, 'src/ui/legacy.css'), '.old {\n  color: #ff00aa;\n}\n');
  writeFileSync(join(root, 'src/ui/café.css'), '.c {\n  color: #0f172a;\n}\n');
  commitAll(root, 'legacy');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const s = await runPolishStart(root, { slug: 'move', screens: ['cart', 'home'], config: CONFIG, now: NOW });
  const wt = s.worktree;
  // a shot saved inside the worktree before it is recorded
  const inside = join(wt, 'shot.png');
  writeFileSync(inside, readFileSync(image(shots, 'x.png', 1)));
  runPolishShot(wt, { slug: 'move', screen: 'cart', when: 'before', image: inside, now: NOW });
  runPolishShot(wt, { slug: 'move', screen: 'home', when: 'before', image: image(shots, 'h.png', 5), now: NOW });
  git(wt, 'mv', 'src/ui/legacy.css', 'src/ui/old.css');
  writeFileSync(join(wt, 'src/ui/café.css'), '.c {\n  color: #abcdef;\n}\n');
  git(wt, 'add', '-A', 'src');
  git(wt, 'commit', '-q', '-m', 'move and change');
  writeFileSync(inside, readFileSync(image(shots, 'y.png', 2)));
  runPolishShot(wt, { slug: 'move', screen: 'cart', when: 'after', image: inside, now: NOW });
  runPolishShot(wt, { slug: 'move', screen: 'home', when: 'after', image: inside, now: NOW });
  const c = runPolishCheck(wt, { slug: 'move' });
  const all = c.problems.join('\n');
  assert.ok(!/legacy|old\.css/.test(all), 'a moved file adds no lines');
  assert.match(all, /off-brand colour #abcdef at src\/ui\/café\.css:2/, 'a path with a letter git would quote is read');
  assert.match(all, /the after shots of "cart" and "home" are the same image/);
  // GitHub leaves a moved file's patch out: it adds nothing, so it isn't refused
  const pr = { number: 41, baseRef: 'main', headRef: 'sureship/move', headRepo: REPO, headSha: git(wt, 'rev-parse', 'HEAD') };
  const gh = new RepoGitHub(root, pr);
  gh.listPatches = async () => [{ file: 'src/ui/old.css', status: 'renamed', changes: 0, patch: null }];
  assert.ok(!(await polishOfPull(gh, CONFIG, pr, ['src/ui/old.css'])).problems.some((x) => /didn't show/.test(x)));
});

test('screens named after the start still count, and the gate and the deploy check carry the polish', async () => {
  const { root, shots } = await branded();
  const { runFixStart } = await import('../src/commands/build.js');
  const f = await runFixStart(root, { slug: 'late', title: 'Late', config: CONFIG, now: NOW });
  const wt = f.worktree;
  runPolishScreens(wt, { slug: 'late', screens: ['cart'] });
  runPolishShot(wt, { slug: 'late', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), now: NOW });
  // later commits drop the screens and the shots
  const item = '.sureship/work/late';
  const w = JSON.parse(readFileSync(join(wt, item, 'work.json'), 'utf8'));
  delete w.polish;
  writeFileSync(join(wt, item, 'work.json'), JSON.stringify(w, null, 2) + '\n');
  git(wt, 'rm', '-q', '-r', `${item}/shots.json`, `${item}/shots`);
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  commitAll(wt, 'drop it all');
  const pr = { number: 41, baseRef: 'main', headRef: 'sureship/late', headRepo: REPO, headSha: git(wt, 'rev-parse', 'HEAD') };
  const gh = new RepoGitHub(root, pr);
  const p = await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css']);
  assert.match(p.problems[0], /this branch named screens for cart at [0-9a-f]{7}/);
  // history GitHub won't give is refused, not passed
  gh.pullCommits = async () => null;
  assert.match((await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css'])).problems[0], /couldn't read every commit of this pull request/);

  // the required check gathers it: the gate fails
  const { gatherFacts } = await import('../src/github.js');
  const { FakeGitHub: Fake } = await import('./helpers.js');
  const fake = new Fake({ pr: { ...pr, state: 'open', title: 'Late', body: '', author: 'dev', labels: [] }, files: ['src/ui/cart.css'] });
  fake.getFile = async (path, ref) => (path === '.sureship/config.json' ? fake.configText : path === `${item}/shots.json` ? '{"schema":"sureship/shots@1","shots":[]}' : path === `${item}/work.json` ? JSON.stringify(w) : null);
  const facts = await gatherFacts(fake, CONFIG, 41, fake.pr);
  assert.match(facts.polish.problems[0], /shots\.json records shots, but .*names no screens/);
  const g = evaluate(CONFIG, { ...facts, verdict: factsFor(pr, null).verdict });
  assert.ok(g.problems.some((x) => /^polish: .*shots\.json records shots/.test(x)), g.problems.join('\n'));
});

test('the brand reader reads a rule on one line, a mixin, a font for a use, and a comment in a component', () => {
  assert.deepEqual(coloursIn('.x { background: #e11d48; } .y {', { css: true }).map((c) => c.value), ['#e11d48']);
  assert.deepEqual(coloursIn('.x,.y{color:#e11d48}.z{', { css: true }).map((c) => c.value), ['#e11d48']);
  assert.deepEqual(coloursIn('@include tint(#e11d48) {', { css: true }).map((c) => c.value), ['#e11d48']);
  assert.deepEqual(coloursIn('#add, #face {', { css: true }), []);
  assert.deepEqual(brandOf(rulesWith('- Colours: #0F172A\n- Fonts: Inter for body, Playfair Display for headings')).fonts, ['inter', 'playfair display']);
  const brand = brandOf(rulesWith(BRAND));
  assert.deepEqual(brandCheck(brand, [{ file: 'src/Cart.vue', line: 1, text: '  // fixes #123' }]).problems, []);
});

test("a merge doesn't hide the commits that named screens, and a history GitHub cuts short is refused", async () => {
  const { root, shots } = await branded();
  const { runFixStart } = await import('../src/commands/build.js');
  const f = await runFixStart(root, { slug: 'side', title: 'Side', config: CONFIG, now: NOW });
  const wt = f.worktree;
  const start = git(wt, 'rev-parse', 'HEAD');
  const item = '.sureship/work/side';
  const before = readFileSync(join(wt, item, 'work.json'), 'utf8');
  runPolishScreens(wt, { slug: 'side', screens: ['cart'] });
  runPolishShot(wt, { slug: 'side', screen: 'cart', when: 'before', image: image(shots, 'b.png', 1), now: NOW });
  // the record put back as it was, and the shots gone, on one side
  writeFileSync(join(wt, item, 'work.json'), before);
  git(wt, 'rm', '-q', '-r', `${item}/shots.json`, `${item}/shots`);
  commitAll(wt, 'put it back');
  const side = git(wt, 'rev-parse', 'HEAD');
  // the change on the other side, then a merge of the two
  git(wt, 'checkout', '-q', '-B', 'sureship/side', start);
  writeFileSync(join(wt, 'src/ui/cart.css'), '.cart {\n  color: #ff00aa;\n}\n');
  commitAll(wt, 'pink');
  git(wt, 'merge', '-q', '--no-edit', side);
  const pr = { number: 41, baseRef: 'main', headRef: 'sureship/side', headRepo: REPO, headSha: git(wt, 'rev-parse', 'HEAD') };
  const gh = new RepoGitHub(root, pr);
  const p = await polishOfPull(gh, CONFIG, pr, ['src/ui/cart.css']);
  assert.ok(p, 'the merge doesn\'t make it ordinary work');
  assert.match(p.problems[0], /this branch named screens for cart at [0-9a-f]{7}/);
  // more commits than GitHub listed: refused
  const plain = await runFixStart(root, { slug: 'plain', title: 'Plain', config: CONFIG, now: NOW });
  const pr2 = { number: 42, baseRef: 'main', headRef: 'sureship/plain', headRepo: REPO, headSha: git(plain.worktree, 'rev-parse', 'HEAD'), commits: 300 };
  const p2 = await polishOfPull(new RepoGitHub(root, pr2), CONFIG, pr2, ['src/a.js']);
  assert.match(p2.problems[0], /couldn't read every commit of this pull request/);
  assert.equal(await polishOfPull(new RepoGitHub(root, { ...pr2, commits: 1 }), CONFIG, { ...pr2, commits: 1 }, ['src/a.js']), null);
});

test('ids in :not() and :is() are a selector, and a // in a string or a template is no comment', () => {
  assert.deepEqual(coloursIn('.btn:not(#fade) {', { css: true }), []);
  assert.deepEqual(coloursIn('a:is(#cafe, #bad) > b {', { css: true }), []);
  assert.deepEqual(coloursIn('const s = " //", c = "#e11d48"', { script: 'code' }).map((c) => c.value), ['#e11d48']);
  assert.deepEqual(coloursIn('<b>a // b</b><i style="color:#e11d48">', { script: 'component' }).map((c) => c.value), ['#e11d48']);
  assert.deepEqual(coloursIn('  // fixes #123', { script: 'component' }), []);
});

test('a colour after a // in JSX text, in a call or in a nested SCSS property is read; an issue number in a comment is not', () => {
  assert.deepEqual(coloursIn("<p>Price // month</p><b style={{ color: '#ff00aa' }}>", { script: 'code' }).map((c) => c.value), ['#ff00aa']);
  assert.deepEqual(coloursIn('const x = 1; // fixes #123', { script: 'code' }), []);
  assert.deepEqual(coloursIn('const x = 1; // was #ff00aa', { script: 'code' }).map((c) => c.value), ['#ff00aa'], 'a colour in a comment is still read');
  assert.deepEqual(coloursIn('  color:is(#ff00aa);', { css: true }).map((c) => c.value), ['#ff00aa']);
  assert.deepEqual(coloursIn('  border:solid #ff00aa {', { css: true }).map((c) => c.value), ['#ff00aa']);
  assert.deepEqual(coloursIn('a:not(:nth-child(2n), #abc) {', { css: true }), []);
  assert.deepEqual(coloursIn('a:hover, #add {', { css: true }), []);
});

test('digits after a // count as a colour where a value goes, and colons decide a selector', () => {
  for (const line of ["<p>Price // month</p><b style={{ color: '#111827' }}>", '<p>a // b</p><i style="color:#222222">', '<p>Price // month</p><b className="text-[#374151]">']) {
    assert.equal(coloursIn(line, { script: 'code' }).length, 1, line);
  }
  assert.equal(coloursIn('// 2024 <span style="color:#222222">', { script: 'component' }).length, 1);
  assert.deepEqual(coloursIn('// fixes #123 and #456', { script: 'code' }), []);
  assert.deepEqual(coloursIn('  scrollbar-color:auto #ff00aa {', { css: true }).map((c) => c.value), ['#ff00aa']);
  assert.deepEqual(coloursIn('  -webkit-text-stroke:thin #ff00aa {', { css: true }).map((c) => c.value), ['#ff00aa']);
  assert.deepEqual(coloursIn('a:nth-child(2n) #add {', { css: true }), []);
  assert.deepEqual(coloursIn('a::before, b:focus-visible #face {', { css: true }), []);
});

test('a value that starts like a pseudo-class, SCSS interpolation and a declaration after a // are read', async () => {
  for (const line of ['  background:left #ff00aa #{$x};', 'background:right #ff00aa { repeat: no-repeat; }', 'background:local #ff00aa {', 'text-emphasis:open #ff00aa {', '  color:state(x) #ff00aa {']) {
    assert.deepEqual(coloursIn(line, { css: true }).map((c) => c.value), ['#ff00aa'], line);
  }
  for (const line of ['  /* see // docs */ box-shadow: inset 0 0 0 1px #222222;', '  a // b; border: 1px solid #222222;']) {
    assert.equal(coloursIn(line, { script: 'code' }).length, 1, line);
  }
  assert.equal(coloursIn('// a b: #222222', { script: 'component' }).length, 1);
  assert.deepEqual(coloursIn('// fixes #123', { script: 'code' }), []);
  assert.deepEqual(coloursIn('a:hover #add {', { css: true }), []);
  // GitHub lists no commits and doesn't say how many there are: refused
  const { root } = await branded();
  const { runFixStart } = await import('../src/commands/build.js');
  const plain = await runFixStart(root, { slug: 'bare', title: 'Bare', config: CONFIG, now: NOW });
  const pr = { number: 43, baseRef: 'main', headRef: 'sureship/bare', headRepo: REPO, headSha: git(plain.worktree, 'rev-parse', 'HEAD') };
  const gh = new RepoGitHub(root, pr);
  gh.pullCommits = async () => [];
  const p = await polishOfPull(gh, CONFIG, pr, ['src/a.js']);
  assert.match(p.problems[0], /couldn't read every commit of this pull request/);
});

test('a colour beside SCSS interpolation, in an @if, at the end of a call or after a url is read', () => {
  for (const line of ['  background: #ff00aa#{$a};', '  border: 1px solid #{$w}#ff00aa;', '@if $c == #ff00aa {', '@else if $c != #ff00aa {', 'if color == #ff00aa {', '  #ff00aa) {', '.m(1; #ff00aa) {', '/* old */ background:left #ff00aa {', '  *background:left #ff00aa {', '  #ff00aa #{if($a, #{$b}, c)},']) {
    assert.deepEqual(coloursIn(line, { css: true }).map((c) => c.value), ['#ff00aa'], line);
  }
  for (const line of ['  background: url( //cdn.example.com/a.png) #000000;', '  mask: url( //x/m.svg) no-repeat #222222;']) {
    assert.equal(coloursIn(line, { script: 'code' }).length, 1, line);
  }
  assert.deepEqual(coloursIn('.btn:not(#fade) {', { css: true }), []);
  assert.deepEqual(coloursIn('const x = 1; // fixes #123', { script: 'code' }), []);
});
