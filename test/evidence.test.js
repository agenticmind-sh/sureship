import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate, runGates, gatesFor, requiredGatesFor, redact, isPassing } from '../src/evidence.js';
import { config, SHA } from './helpers.js';

const gate = (run, extra = {}) => ({ name: 'g', run, paths: ['**'], required: true, retries: 1, timeoutMinutes: 1, ...extra });

test('a passing gate records the command, exit code, commit and output digest', () => {
  const e = runGate(gate(`node -e "console.log('ok')"`), { sha: SHA });
  assert.equal(e.status, 'pass');
  assert.equal(e.exitCode, 0);
  assert.equal(e.sha, SHA);
  assert.equal(e.attempts.length, 1);
  assert.match(e.attempts[0].outputDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(e.attempts[0].outputTail, /ok/);
});

test('a failing gate is retried once and stays a failure', () => {
  const e = runGate(gate(`node -e "process.exit(3)"`), { sha: SHA });
  assert.equal(e.status, 'fail');
  assert.equal(e.exitCode, 3);
  assert.equal(e.attempts.length, 2);
  assert.ok(!isPassing(e.status));
});

test('a gate that fails then passes is recorded as flaky, with both runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sureship-flaky-'));
  const marker = join(dir, 'ran-once').replace(/\\/g, '/');
  const script = `const fs=require('fs');if(fs.existsSync('${marker}'))process.exit(0);fs.writeFileSync('${marker}','x');process.exit(1)`;
  const e = runGate(gate(`node -e "${script}"`), { sha: SHA });
  assert.equal(e.status, 'flaky');
  assert.equal(e.attempts.length, 2);
  assert.ok(isPassing(e.status));
});

test('retries: 0 means one run only', () => {
  const e = runGate(gate(`node -e "process.exit(1)"`, { retries: 0 }), { sha: SHA });
  assert.equal(e.attempts.length, 1);
});

test('a gate that runs too long is a timeout, not a pass', () => {
  const e = runGate(gate(`node -e "setTimeout(()=>{},5000)"`, { timeoutMinutes: 0.01 }), { sha: SHA });
  assert.equal(e.status, 'timeout');
  assert.ok(!isPassing(e.status));
});

test('only gates whose paths match the change are needed', () => {
  const c = config();
  assert.deepEqual(gatesFor(c, ['src/a.js']).map((g) => g.name), ['test', 'lint']);
  assert.deepEqual(gatesFor(c, ['cmd/main.go']).map((g) => g.name), ['test', 'go-test', 'lint']);
  assert.deepEqual(requiredGatesFor(c, ['cmd/main.go']).map((g) => g.name), ['test', 'go-test']);
});

test('runGates records gates the change does not need as not-needed', () => {
  const c = config({ gates: [
    { name: 'js', run: `node -e "0"`, paths: ['**/*.js'] },
    { name: 'go', run: `node -e "process.exit(1)"`, paths: ['**/*.go'] },
  ] });
  const seen = [];
  const ev = runGates(c, ['a.js'], { sha: SHA, onResult: (e) => seen.push(e.gate) });
  assert.equal(ev.schema, 'sureship/evidence@1');
  assert.deepEqual(ev.gates.map((g) => [g.gate, g.status]), [['js', 'pass'], ['go', 'not-needed']]);
  assert.deepEqual(seen, ['js', 'go']);
});

test('output that looks like a secret is redacted', () => {
  const out = redact('token ghp_' + 'x'.repeat(36) + ' and postgres://user:hunter2@db:5432/app and AKIA' + 'A'.repeat(16));
  assert.ok(!out.includes('hunter2'));
  assert.ok(!out.includes('ghp_x'));
  assert.ok(!out.includes('AKIAAAAA'));
  assert.match(out, /\[redacted\]/);
});
