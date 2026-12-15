// The plugin files are part of the product: check they parse and stay small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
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
