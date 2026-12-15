// The plugin files are part of the product: check they parse and stay small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(root, p), 'utf8');
const SKILL_LINE_BUDGET = 150;

test('plugin and marketplace manifests match the package', () => {
  const pkg = JSON.parse(read('package.json'));
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  const market = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.equal(plugin.name, 'sureship');
  assert.equal(plugin.version, pkg.version);
  assert.equal(market.plugins[0].name, plugin.name);
});

test('every skill and agent has a name and description, and stays under its size budget', () => {
  const files = [
    ...readdirSync(join(root, 'skills')).map((d) => `skills/${d}/SKILL.md`),
    ...readdirSync(join(root, 'agents')).map((f) => `agents/${f}`),
  ];
  assert.ok(files.length >= 4);
  for (const f of files) {
    const text = read(f);
    const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(fm, `${f} has front matter`);
    assert.match(fm[1], /^name: [a-z][a-z0-9-]*$/m, `${f} has a name`);
    assert.match(fm[1], /^description: .{20,}$/m, `${f} has a description`);
    assert.ok(text.split('\n').length <= SKILL_LINE_BUDGET, `${f} is over ${SKILL_LINE_BUDGET} lines`);
  }
});

test('the action runs the shipped entry point', () => {
  const action = read('action.yml');
  assert.match(action, /using: node24/);
  assert.match(action, /main: src\/action\.js/);
});

test('the plugin icon is a square PNG the plugin directory accepts', () => {
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  assert.equal(plugin.icon, '.claude-plugin/icon.png');
  const png = readFileSync(join(root, plugin.icon));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, height, 'icon is square');
  assert.ok(width >= 512 && width <= 2048, `icon is ${width}px, needs 512 to 2048`);
  assert.ok(png.length < 2 * 1024 * 1024, 'icon is under 2 MB');
});

test('the CLI lives outside bin/ and every reference to it points at the real file', () => {
  // claude.ai refuses plugins with files in bin/, so the CLI is src/cli.js.
  assert.ok(!existsSync(join(root, 'bin')), 'no bin/ folder');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.bin.sureship, 'src/cli.js');
  assert.ok(existsSync(join(root, pkg.bin.sureship)));
  assert.match(read(pkg.bin.sureship), /^#!\/usr\/bin\/env node\n/);
  for (const skill of ['skills/init/SKILL.md', 'skills/review/SKILL.md', 'skills/idea/SKILL.md', 'skills/spec/SKILL.md']) {
    assert.match(read(skill), /\$CLAUDE_PLUGIN_ROOT\/src\/cli\.js/, `${skill} runs src/cli.js`);
  }
});

test('the marketplace has a description for the plugin directory', () => {
  const market = JSON.parse(read('.claude-plugin/marketplace.json'));
  assert.ok(market.description && market.description.length >= 40);
});
