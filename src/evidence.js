// Gates are the project's own commands (build, tests, lint). Sureship runs the ones a change
// needs, retries a failure once to tell a flaky test from a real failure, and records what
// happened: the command, exit code, commit, time taken and a digest of the output.
// A required gate that did not run is never a pass.

import { spawnSync } from 'node:child_process';
import { commandEnv } from './proxy.js';
import { createHash } from 'node:crypto';
import { filterFiles } from './glob.js';

export const GATE_STATUS = Object.freeze(['pass', 'flaky', 'fail', 'timeout', 'not-needed']);
const PASSING = new Set(['pass', 'flaky']);

export function isPassing(status) {
  return PASSING.has(status);
}

/** Gates whose paths match at least one changed file. */
export function gatesFor(config, changedFiles) {
  return config.gates.filter((g) => filterFiles(changedFiles, g.paths).length > 0);
}

/** Required gates for a change: these must pass on the reviewed commit before a merge. */
export function requiredGatesFor(config, changedFiles) {
  return gatesFor(config, changedFiles).filter((g) => g.required);
}

const SECRET_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/]+:[^\s@/]+@/gi,
];

/** Remove things that look like secrets before output is stored or posted. */
export function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

export function tail(text, lines = 30, maxBytes = 3000) {
  const t = String(text).split('\n').slice(-lines).join('\n');
  return t.length > maxBytes ? t.slice(t.length - maxBytes) : t;
}

function runOnce(gate, cwd, env) {
  const started = Date.now();
  const res = spawnSync(gate.run, {
    cwd,
    env: commandEnv(env),
    shell: true,
    encoding: 'utf8',
    timeout: gate.timeoutMinutes * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  return {
    exitCode: res.status,
    timedOut,
    durationMs: Date.now() - started,
    outputDigest: 'sha256:' + createHash('sha256').update(output).digest('hex'),
    outputTail: redact(tail(output)),
  };
}

/** Run one gate, retrying a failure up to `gate.retries` times. Returns an evidence entry. */
export function runGate(gate, { cwd = process.cwd(), sha, env = process.env } = {}) {
  const attempts = [];
  const tries = 1 + (gate.retries ?? 1);
  for (let i = 0; i < tries; i++) {
    const a = runOnce(gate, cwd, env);
    attempts.push(a);
    if (a.exitCode === 0 || a.timedOut) break;
  }
  const last = attempts[attempts.length - 1];
  let status;
  if (last.timedOut) status = 'timeout';
  else if (last.exitCode === 0) status = attempts.length > 1 ? 'flaky' : 'pass';
  else status = 'fail';
  return {
    gate: gate.name,
    command: gate.run,
    required: gate.required,
    sha,
    status,
    exitCode: last.exitCode,
    durationMs: attempts.reduce((n, a) => n + a.durationMs, 0),
    attempts,
    at: new Date().toISOString(),
  };
}

/**
 * Run every gate the change needs. Gates that the change does not touch are recorded as
 * not-needed so the record shows they were considered. `onResult` is called after each gate.
 */
export function runGates(config, changedFiles, { cwd, sha, env, only, onResult } = {}) {
  const needed = new Set(gatesFor(config, changedFiles).map((g) => g.name));
  const results = [];
  for (const gate of config.gates) {
    if (only && !only.includes(gate.name)) continue;
    let entry;
    if (!needed.has(gate.name)) {
      entry = { gate: gate.name, command: gate.run, required: gate.required, sha, status: 'not-needed', at: new Date().toISOString() };
    } else {
      entry = runGate(gate, { cwd, sha, env });
    }
    results.push(entry);
    onResult?.(entry);
  }
  return { schema: 'sureship/evidence@1', sha, gates: results };
}

export const evidenceEntrySchema = {
  type: 'object',
  required: ['gate', 'sha', 'status'],
  properties: {
    gate: { type: 'string', minLength: 1 },
    command: { type: 'string' },
    required: { type: 'boolean' },
    sha: { type: 'string', pattern: '^[0-9a-f]{7,64}$' },
    status: { type: 'string', enum: GATE_STATUS },
    exitCode: { type: ['integer', 'null'] },
    durationMs: { type: 'number', min: 0 },
    attempts: { type: 'array' },
    at: { type: 'string' },
  },
};
