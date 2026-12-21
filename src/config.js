// The project's Sureship settings live in `.sureship/config.json`, committed with the code.
// The GitHub check always reads them from the pull request's base branch, so a pull request
// cannot switch enforcement off for itself.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertValid } from './schema.js';
import { PATHS, SUPPORTED_PATHS } from './state.js';
import { parsePublicKey, keyIdOf } from './signing.js';
import { insideProject } from './tree.js';
import { DEFAULT_RULES_FILE } from './rules.js';

export const CONFIG_FILE = '.sureship/config.json';
export const CHECK_CONTEXT = 'sureship/verdict';
export const VERDICT_MARKER = 'sureship:verdict';

const gateSchema = {
  type: 'object',
  required: ['name', 'run'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]*$' },
    run: { type: 'string', minLength: 1 },
    paths: { type: 'array', items: { type: 'string', minLength: 1 } },
    required: { type: 'boolean' },
    timeoutMinutes: { type: 'number', min: 1, max: 240 },
    retries: { type: 'integer', min: 0, max: 2 },
  },
};

export const configSchema = {
  type: 'object',
  required: ['version'],
  additionalProperties: false,
  properties: {
    $schema: { type: 'string' },
    version: { type: 'integer', enum: [1] },
    mode: { type: 'string', enum: ['enforce', 'warn', 'off'] },
    path: { type: 'string', enum: Object.keys(PATHS) },
    baseBranches: { type: 'array', items: { type: 'string', minLength: 1 } },
    mergeMethod: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
    rules: { type: 'string' },
    worktrees: { type: 'string', minLength: 1 },
    skip: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allowed: { type: 'boolean' },
        label: { type: 'string', minLength: 1 },
      },
    },
    reviewers: {
      type: 'object',
      additionalProperties: false,
      properties: {
        keys: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'publicKey'],
            additionalProperties: false,
            properties: {
              name: { type: 'string', minLength: 1 },
              publicKey: { type: 'string', pattern: '^[A-Za-z0-9+/=\\s]+$' },
            },
          },
        },
      },
    },
    risk: {
      type: 'object',
      additionalProperties: false,
      properties: {
        humanSignoff: { type: 'array', items: { type: 'string', minLength: 1 } },
        authorSignoff: { type: 'boolean' },
      },
    },
    review: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxRounds: { type: 'integer', min: 1, max: 10 },
        requireSecurityPass: { type: 'boolean' },
        planSignoff: { type: 'boolean' },
        securityAudit: { type: 'string', enum: ['off', 'advise', 'require'] },
      },
    },
    gates: { type: 'array', items: gateSchema },
  },
};

export const DEFAULTS = Object.freeze({
  mode: 'enforce',
  path: 'review-only',
  baseBranches: ['main'],
  mergeMethod: 'squash',
  rules: '.sureship/rules.md',
  skip: { allowed: true, label: 'sureship:skip' },
  reviewers: { keys: [] },
  risk: {
    humanSignoff: [
      '**/migrations/**',
      '**/{auth,login,session,sessions}/**',
      '**/{payment,payments,billing,checkout}/**',
    ],
  },
  review: { maxRounds: 3, requireSecurityPass: true, planSignoff: true, securityAudit: 'advise' },
  gates: [],
});

/** Validate a raw config object and fill in defaults. Throws on any problem. */
export const REMOVED_REVIEWER_FIELDS = ['trusted', 'allowWriteAccess', 'allowPrAuthor'];

export function normalizeConfig(raw) {
  const old = REMOVED_REVIEWER_FIELDS.filter((f) => raw?.reviewers && f in raw.reviewers);
  if (old.length) {
    throw new Error(
      `${CONFIG_FILE}: reviewers.${old.join(', reviewers.')} no longer exist. Who posts a verdict proves nothing, ` +
        'because anyone with write access can post or edit a comment. Verdicts now count only when signed with a ' +
        'reviewer key: run `sureship keys new` and list the key under reviewers.keys.',
    );
  }
  assertValid(raw, configSchema, CONFIG_FILE);
  const cfg = {
    ...DEFAULTS,
    ...raw,
    skip: { ...DEFAULTS.skip, ...(raw.skip || {}) },
    reviewers: { ...DEFAULTS.reviewers, ...(raw.reviewers || {}) },
    risk: { ...DEFAULTS.risk, ...(raw.risk || {}) },
    review: { ...DEFAULTS.review, ...(raw.review || {}) },
    gates: (raw.gates || []).map((g) => ({ paths: ['**'], required: true, retries: 1, timeoutMinutes: 30, ...g })),
  };
  if (!SUPPORTED_PATHS.includes(cfg.path)) {
    throw new Error(
      `${CONFIG_FILE}: path "${cfg.path}" is planned but not in this version yet. ` +
        `Use one of: ${SUPPORTED_PATHS.join(', ')}.`,
    );
  }
  cfg.reviewers.keys = cfg.reviewers.keys.map((k, i) => {
    let key;
    try {
      key = parsePublicKey(k.publicKey);
    } catch (e) {
      throw new Error(`${CONFIG_FILE}: reviewers.keys[${i}] ("${k.name}") ${e.message}`);
    }
    return { name: k.name, publicKey: k.publicKey.replace(/\s+/g, ''), keyId: keyIdOf(key), key };
  });
  const ids = new Set();
  for (const k of cfg.reviewers.keys) {
    if (ids.has(k.keyId)) throw new Error(`${CONFIG_FILE}: reviewer key "${k.name}" is listed twice`);
    ids.add(k.keyId);
  }
  const names = new Set();
  for (const g of cfg.gates) {
    if (names.has(g.name)) throw new Error(`${CONFIG_FILE}: gate "${g.name}" is listed twice`);
    names.add(g.name);
  }
  return cfg;
}

export function parseConfigText(text, source = CONFIG_FILE) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${source} is not valid JSON: ${e.message}`);
  }
  return normalizeConfig(raw);
}

export function loadConfig(root = process.cwd()) {
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) {
    throw new Error(`No ${CONFIG_FILE} in ${root}. Run \`npx sureship init\` first.`);
  }
  return parseConfigText(readFileSync(file, 'utf8'), file);
}

/** The rule file the settings name, or the default. Broken settings are an error: they decide the file. */
export function rulesFileOf(root) {
  if (!existsSync(join(root, CONFIG_FILE))) return DEFAULT_RULES_FILE;
  return insideProject(loadConfig(root).rules || DEFAULT_RULES_FILE);
}
