// Signed verdicts. A pull request comment can be posted, or edited, by anyone with write
// access, so who posted a verdict proves nothing. What counts is a signature: the reviewer
// signs each verdict with a private key that only the review environment holds, and the
// check verifies it against the public keys listed in the settings on the base branch.
// The signature covers the repository and the whole verdict (pull request, head commit,
// decision, findings, evidence, time), so a verdict can't be edited, moved to another
// pull request or commit, or replayed in another repository.

import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SIGNATURE_ALG = 'ed25519';
const MESSAGE_PREFIX = 'sureship/verdict-signature@1';

/** JSON with object keys sorted at every level, so the same verdict always signs the same bytes. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The exact bytes that are signed: a fixed prefix, the repository, and the verdict without its signature. */
export function signedMessage(verdict, repo, prefix = MESSAGE_PREFIX) {
  if (!repo) throw new Error('the repository (owner/name) is needed to sign or verify a verdict');
  const { signature, ...rest } = verdict;
  return Buffer.from(`${prefix}\n${String(repo).toLowerCase()}\n${canonicalJson(rest)}`, 'utf8');
}

/** A short, stable id for a public key: the first 16 hex digits of its SHA-256. */
export function keyIdOf(publicKeyObject) {
  const der = publicKeyObject.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex').slice(0, 16);
}

/** Parse a public key as written in the settings (base64 of the SPKI DER bytes). Throws if it isn't Ed25519. */
export function parsePublicKey(text) {
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(String(text).trim(), 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new Error('is not a valid public key (expected the base64 text that `sureship keys new` prints)');
  }
  if (key.asymmetricKeyType !== SIGNATURE_ALG) throw new Error(`is a ${key.asymmetricKeyType} key; Sureship uses ${SIGNATURE_ALG}`);
  return key;
}

export function publicKeyText(publicKeyObject) {
  return publicKeyObject.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** A new key pair. The private key is PKCS#8 PEM; the public key is base64 for the settings file. */
export function generateSigningKey() {
  const { privateKey, publicKey } = generateKeyPairSync(SIGNATURE_ALG);
  return {
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    publicKey: publicKeyText(publicKey),
    keyId: keyIdOf(publicKey),
  };
}

export function defaultKeyFile(env = process.env) {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');
  return join(base, 'sureship', 'signing-key.pem');
}

/** Turn private key text (PEM, or base64 PKCS#8 DER) into a signing key description. */
export function signingKeyFrom(text, source) {
  const t = String(text).trim();
  let key;
  try {
    key = t.startsWith('-----BEGIN')
      ? createPrivateKey(t)
      : createPrivateKey({ key: Buffer.from(t, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    throw new Error(`the signing key from ${source} could not be read`);
  }
  if (key.asymmetricKeyType !== SIGNATURE_ALG) throw new Error(`the signing key from ${source} is ${key.asymmetricKeyType}, not ${SIGNATURE_ALG}`);
  const pub = createPublicKey(key);
  return { key, publicKey: publicKeyText(pub), keyId: keyIdOf(pub), source };
}

/**
 * The reviewer's private key, from SURESHIP_SIGNING_KEY (the key itself), then
 * SURESHIP_SIGNING_KEY_FILE, then the default file. Returns null when there is none.
 */
export function loadSigningKey(env = process.env) {
  if (env.SURESHIP_SIGNING_KEY) return signingKeyFrom(env.SURESHIP_SIGNING_KEY, 'SURESHIP_SIGNING_KEY');
  const file = env.SURESHIP_SIGNING_KEY_FILE || defaultKeyFile(env);
  if (!existsSync(file)) {
    if (env.SURESHIP_SIGNING_KEY_FILE) throw new Error(`SURESHIP_SIGNING_KEY_FILE points to ${file}, which does not exist`);
    return null;
  }
  return signingKeyFrom(readFileSync(file, 'utf8'), file);
}

/** Return a copy of the verdict with its signature. */
export function signVerdict(verdict, repo, signingKey, prefix = MESSAGE_PREFIX) {
  const { signature, ...rest } = verdict;
  const value = sign(null, signedMessage(rest, repo, prefix), signingKey.key).toString('base64');
  return { ...rest, signature: { alg: SIGNATURE_ALG, keyId: signingKey.keyId, value } };
}

/**
 * Check a verdict's signature against the reviewer keys from the settings.
 * keys: [{ name, keyId, key (KeyObject) }]. Returns { ok: true, key } or { ok: false, reason }.
 * Other signed records (a concept confirmation) pass their own prefix, so a signature made for
 * one kind of record never counts for another.
 */
export function verifyVerdict(verdict, repo, keys, prefix = MESSAGE_PREFIX, { changed = 'the comment was changed after signing, or it was signed for another repository' } = {}) {
  const s = verdict.signature;
  if (!s) return { ok: false, reason: 'it is not signed' };
  if (s.alg !== SIGNATURE_ALG) return { ok: false, reason: `its signature uses "${s.alg}", not ${SIGNATURE_ALG}` };
  const key = keys.find((k) => k.keyId === s.keyId);
  if (!key) return { ok: false, reason: `it is signed with key ${s.keyId}, which is not in reviewers.keys on the base branch` };
  let good = false;
  try {
    good = verify(null, signedMessage(verdict, repo, prefix), key.key, Buffer.from(String(s.value), 'base64'));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: `its signature does not match (${changed})` };
  return { ok: true, key };
}
