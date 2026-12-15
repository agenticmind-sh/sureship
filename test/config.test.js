import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig, parseConfigText, loadConfig, DEFAULTS } from '../src/config.js';
import { validate } from '../src/schema.js';

test('defaults fill in a minimal config, enforce first', () => {
  const c = normalizeConfig({ version: 1 });
  assert.equal(c.mode, 'enforce');
  assert.equal(c.path, 'review-only');
  assert.deepEqual(c.baseBranches, ['main']);
  assert.equal(c.skip.label, 'sureship:skip');
  assert.equal(c.review.requireSecurityPass, true);
  assert.deepEqual(c.risk.humanSignoff, DEFAULTS.risk.humanSignoff);
});

test('gates get default paths, required, retries and timeout', () => {
  const c = normalizeConfig({ version: 1, gates: [{ name: 'test', run: 'npm test' }] });
  assert.deepEqual(c.gates[0], { name: 'test', run: 'npm test', paths: ['**'], required: true, retries: 1, timeoutMinutes: 30 });
});

test('rejects unknown fields, bad modes and bad gate names', () => {
  assert.throws(() => normalizeConfig({ version: 1, mood: 'x' }), /mood: is not a known field/);
  assert.throws(() => normalizeConfig({ version: 1, mode: 'strict' }), /mode: must be one of/);
  assert.throws(() => normalizeConfig({ version: 1, gates: [{ name: 'Bad Name', run: 'x' }] }), /does not match/);
  assert.throws(() => normalizeConfig({ version: 2 }), /version: must be one of/);
  assert.throws(() => normalizeConfig({}), /version: is required/);
});

test('rejects duplicate gate names', () => {
  assert.throws(() => normalizeConfig({ version: 1, gates: [{ name: 't', run: 'a' }, { name: 't', run: 'b' }] }), /listed twice/);
});

test('paths planned for later versions are refused with a clear message', () => {
  assert.throws(() => normalizeConfig({ version: 1, path: 'full' }), /planned but not in this version/);
  assert.throws(() => normalizeConfig({ version: 1, path: 'review-qa' }), /planned but not in this version/);
});

test('parseConfigText reports bad JSON', () => {
  assert.throws(() => parseConfigText('{ nope'), /not valid JSON/);
});

test('loadConfig reads .sureship/config.json and explains a missing file', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-cfg-'));
  assert.throws(() => loadConfig(root), /Run `npx sureship init` first/);
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, mode: 'warn' }));
  assert.equal(loadConfig(root).mode, 'warn');
});

test('the validator handles types, enums, ranges and nested arrays', () => {
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer', min: 1, max: 3 }, l: { type: 'array', items: { type: 'string' } } } };
  assert.deepEqual(validate({ n: 2, l: ['a'] }, schema), []);
  assert.match(validate({ n: 0 }, schema).join(), /must be >= 1/);
  assert.match(validate({ n: 1.5 }, schema).join(), /expected integer/);
  assert.match(validate({ n: 1, l: [3] }, schema).join(), /\$\.l\[0\]: expected string/);
  assert.match(validate([], schema).join(), /expected object, got array/);
});

test('reviewer keys are parsed and checked; the old account-based fields are refused with a way forward', async () => {
  const { KEY } = await import('./helpers.js');
  const c = normalizeConfig({ version: 1, reviewers: { keys: [{ name: 'laptop', publicKey: KEY.publicKey }] } });
  assert.equal(c.reviewers.keys[0].keyId, KEY.keyId);
  assert.deepEqual(normalizeConfig({ version: 1 }).reviewers.keys, []);
  assert.throws(() => normalizeConfig({ version: 1, reviewers: { keys: [{ name: 'x', publicKey: 'bm90IGEga2V5' }] } }), /reviewers\.keys\[0\] \("x"\) is not a valid public key/);
  assert.throws(() => normalizeConfig({ version: 1, reviewers: { keys: [{ name: 'a', publicKey: KEY.publicKey }, { name: 'b', publicKey: KEY.publicKey }] } }), /listed twice/);
  assert.throws(() => normalizeConfig({ version: 1, reviewers: { trusted: ['bot'], allowWriteAccess: false } }), /reviewers\.trusted, reviewers\.allowWriteAccess no longer exist.*sureship keys new/);
});
