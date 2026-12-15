// `sureship keys new` makes the reviewer's signing key. The private key stays on the machine
// (or in the secret store) where reviews run; the public key goes in .sureship/config.json,
// where the check reads it from the base branch. `sureship keys show` prints the public key
// of the key in use, to add it to another repo's settings.

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_FILE } from '../config.js';
import { generateSigningKey, defaultKeyFile, loadSigningKey } from '../signing.js';

/** Add a public key to the repo's settings file, keeping everything else. Returns true when it changed the file. */
export function addKeyToConfig(root, { name, publicKey }) {
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) return false;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.reviewers ||= {};
  raw.reviewers.keys ||= [];
  if (raw.reviewers.keys.some((k) => k.publicKey === publicKey)) return false;
  raw.reviewers.keys.push({ name, publicKey });
  writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
  return true;
}

export function runKeysNew(root, { out, name = 'reviewer', force = false, env = process.env, log = console.log } = {}) {
  const file = out || env.SURESHIP_SIGNING_KEY_FILE || defaultKeyFile(env);
  if (existsSync(file) && !force) {
    throw new Error(`${file} already exists. Use it (\`sureship keys show\`), or pass --force to replace it; a replaced key stops older settings from accepting new reviews.`);
  }
  const k = generateSigningKey();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, k.privatePem, { mode: 0o600 });
  chmodSync(file, 0o600);
  const added = root ? addKeyToConfig(root, { name, publicKey: k.publicKey }) : false;
  log(`sureship keys: new reviewer key ${k.keyId}`);
  log(`  private key: ${file} (only readable by you; never commit it or paste it anywhere)`);
  log(`  public key:  ${k.publicKey}`);
  log(
    added
      ? `  added it to ${CONFIG_FILE} as "${name}". Commit that and merge it; verdicts count once it is on the base branch.`
      : `  add it to reviewers.keys in ${CONFIG_FILE}: { "name": "${name}", "publicKey": "${k.publicKey}" }`,
  );
  log('  Keep the private key only where reviews run. Anyone who has it can sign a passing review.');
  return { file, ...k, added };
}

export function runKeysShow({ env = process.env, log = console.log } = {}) {
  const k = loadSigningKey(env);
  if (!k) throw new Error('no reviewer signing key here: run `sureship keys new`, or set SURESHIP_SIGNING_KEY or SURESHIP_SIGNING_KEY_FILE');
  log(`key ${k.keyId} from ${k.source}`);
  log(`public key: ${k.publicKey}`);
  return k;
}
