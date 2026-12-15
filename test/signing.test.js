import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { canonicalJson, signVerdict, verifyVerdict, parsePublicKey, signingKeyFrom, keyIdOf } from '../src/signing.js';
import { normalizeConfig } from '../src/config.js';
import { verdict, KEY, OTHER_KEY, REPO, SHA2 } from './helpers.js';

const keys = normalizeConfig({ version: 1, reviewers: { keys: [{ name: 'r', publicKey: KEY.publicKey }] } }).reviewers.keys;

test('canonical JSON sorts keys at every level and drops undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
});

test('a signed verdict verifies, and the key order of its JSON does not matter', () => {
  const v = signVerdict(verdict(), REPO, KEY);
  assert.equal(v.signature.alg, 'ed25519');
  assert.equal(v.signature.keyId, KEY.keyId);
  assert.equal(verifyVerdict(v, REPO, keys).ok, true);
  const reordered = Object.fromEntries(Object.entries(v).reverse());
  assert.equal(verifyVerdict(reordered, REPO, keys).ok, true);
  assert.equal(verifyVerdict(v, 'O/R', keys).ok, true, 'repository names are case-insensitive');
});

test('any change to a signed verdict breaks the signature', () => {
  const v = signVerdict(verdict({ decision: 'changes' }), REPO, KEY);
  for (const changed of [
    { ...v, decision: 'ship' },
    { ...v, headSha: SHA2 },
    { ...v, pr: 8 },
    { ...v, findings: [{ severity: 'nit', title: 'add', file: 'a', line: 1 }] },
    { ...v, createdAt: '2030-01-01T00:00:00Z' },
  ]) {
    assert.match(verifyVerdict(changed, REPO, keys).reason, /does not match/);
  }
  assert.match(verifyVerdict(v, 'o/other', keys).reason, /does not match/);
});

test('unsigned, unknown-key and wrong-algorithm verdicts are refused with a reason', () => {
  assert.equal(verifyVerdict(verdict(), REPO, keys).reason, 'it is not signed');
  assert.match(verifyVerdict(signVerdict(verdict(), REPO, OTHER_KEY), REPO, keys).reason, /not in reviewers\.keys/);
  const v = signVerdict(verdict(), REPO, KEY);
  assert.match(verifyVerdict({ ...v, signature: { ...v.signature, alg: 'none' } }, REPO, keys).reason, /uses "none"/);
  assert.match(verifyVerdict({ ...v, signature: { ...v.signature, value: 'garbage' } }, REPO, keys).reason, /does not match/);
  assert.equal(verifyVerdict(v, REPO, []).ok, false);
});

test('only Ed25519 keys are accepted', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const rsaPub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.throws(() => parsePublicKey(rsaPub), /is a rsa key; Sureship uses ed25519/);
  assert.throws(() => signingKeyFrom(privateKey.export({ format: 'pem', type: 'pkcs8' }), 'x'), /is rsa, not ed25519/);
  assert.throws(() => signingKeyFrom('not a key', 'env'), /could not be read/);
  assert.equal(keyIdOf(parsePublicKey(KEY.publicKey)), KEY.keyId);
});
