// The docs site: every page has a title, the index links every page, every link inside the
// repo points at a file (and a heading) that exists, and the commands page matches --help.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOCS = join(ROOT, 'docs');
const read = (f) => readFileSync(f, 'utf8');
const pages = readdirSync(DOCS).filter((f) => f.endsWith('.md')).sort();

/** The Markdown files a reader follows links in: the docs, the README, the examples. */
function linkedFiles() {
  const out = [join(ROOT, 'README.md'), join(ROOT, 'CHANGELOG.md'), ...pages.map((p) => join(DOCS, p))];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.md')) out.push(p);
    }
  };
  walk(join(ROOT, 'examples'));
  return out;
}

/** GitHub's and Jekyll's heading ids: lower case, punctuation dropped, spaces to dashes. */
export function slugOf(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function headingIds(text) {
  const ids = new Set();
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    let id = slugOf(m[1]);
    for (let n = 1; ids.has(id); n++) id = `${slugOf(m[1])}-${n}`;
    ids.add(id);
  }
  return ids;
}

/** [target, line] for every inline Markdown link and src/href outside code. */
function linksOf(text) {
  const out = [];
  let fence = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) return;
    const bare = line.replace(/`[^`]*`/g, '');
    for (const m of bare.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) out.push([m[1], i + 1]);
    for (const m of bare.matchAll(/(?:src|href|srcset)="([^"]+)"/g)) out.push([m[1], i + 1]);
  });
  return out;
}

test('every docs page has a title, and the index links every page', () => {
  const index = read(join(DOCS, 'index.md'));
  for (const p of pages) {
    assert.match(read(join(DOCS, p)), /^---\ntitle: \S.*\n---\n/, `${p} starts with front matter that gives its title`);
    if (p !== 'index.md') assert.ok(index.includes(`](${p})`), `docs/index.md links ${p}`);
  }
});

test('every link inside the repo points at a file, and at a heading that exists', () => {
  const problems = [];
  const repo = /^https:\/\/github\.com\/agenticmind-sh\/sureship\/(?:blob|tree)\/main\/([^#?]*)(#.*)?$/;
  const site = /^https:\/\/agenticmind-sh\.github\.io\/sureship\/([^#?]*?)(?:\.html)?(#.*)?$/;
  for (const file of linkedFiles()) {
    const where = relative(ROOT, file);
    for (const [href, line] of linksOf(read(file))) {
      let target;
      let anchor = null;
      let m;
      if ((m = repo.exec(href))) {
        target = join(ROOT, decodeURIComponent(m[1]));
        anchor = m[2] || null;
      } else if ((m = site.exec(href))) {
        const page = m[1] || 'index';
        target = join(DOCS, page.endsWith('.md') ? page : `${page}.md`);
        anchor = m[2] || null;
      } else if (/^[a-z]+:/i.test(href) || href.startsWith('//')) {
        continue; // outside the repo: not checked here
      } else {
        const [path, hash] = href.split('#');
        target = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
        anchor = hash != null ? `#${hash}` : null;
      }
      if (!existsSync(target)) {
        problems.push(`${where}:${line}: ${href} points at ${relative(ROOT, target)}, which doesn't exist`);
        continue;
      }
      if (anchor && anchor !== '#' && target.endsWith('.md') && !headingIds(read(target)).has(anchor.slice(1))) {
        problems.push(`${where}:${line}: ${href} names a heading that ${relative(ROOT, target)} doesn't have`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the commands page is what `sureship --help` prints', () => {
  const help = spawnSync(process.execPath, [join(ROOT, 'src/cli.js'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  const page = read(join(DOCS, 'commands.md'));
  const block = /\n```\n([\s\S]*)```\n$/.exec(page);
  assert.ok(block, 'docs/commands.md ends with the help text in a code block');
  assert.equal(block[1], help.stdout, 'docs/commands.md is out of date: paste the output of `node src/cli.js --help` into its code block');
});

test('heading ids follow the site', () => {
  assert.equal(slugOf('Security audit, with Cloudflare\'s skill'), 'security-audit-with-cloudflares-skill');
  assert.equal(slugOf('1. Install the plugin'), '1-install-the-plugin');
  assert.equal(slugOf('`sureship init` and the `--force` flag'), 'sureship-init-and-the---force-flag');
  assert.deepEqual([...headingIds('# A\n## A\n```\n# B\n```\n')], ['a', 'a-1']);
});
