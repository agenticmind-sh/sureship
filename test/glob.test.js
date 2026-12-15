import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matches, filterFiles } from '../src/glob.js';

test('** matches any depth, including none', () => {
  assert.ok(matches('db/migrations/001.sql', '**/migrations/**'));
  assert.ok(matches('migrations/001.sql', '**/migrations/**'));
  assert.ok(matches('a/b/c/migrations/x/y.sql', '**/migrations/**'));
  assert.ok(!matches('src/migrationsx/a.sql', '**/migrations/**'));
  assert.ok(matches('anything/at/all.txt', '**'));
});

test('* stays inside one folder, ? is one character', () => {
  assert.ok(matches('src/a.js', 'src/*.js'));
  assert.ok(!matches('src/lib/a.js', 'src/*.js'));
  assert.ok(matches('a1.go', 'a?.go'));
  assert.ok(!matches('a12.go', 'a?.go'));
  assert.ok(matches('cmd/x/main.go', '**/*.go'));
  assert.ok(matches('main.go', '**/*.go'));
});

test('{a,b} alternatives and escaped regex characters', () => {
  assert.ok(matches('app/payments/x.ts', '**/{payment,payments}/**'));
  assert.ok(matches('app/payment/x.ts', '**/{payment,payments}/**'));
  assert.ok(!matches('app/pay/x.ts', '**/{payment,payments}/**'));
  assert.ok(matches('requirements.txt', 'requirements*.txt'));
  assert.ok(!matches('requirementsXtxt', 'requirements.txt'));
  assert.ok(matches('a+b(c).txt', 'a+b(c).txt'));
});

test('filterFiles keeps the files any glob matches', () => {
  assert.deepEqual(filterFiles(['a.go', 'b.js', 'c/d.go'], ['**/*.go']), ['a.go', 'c/d.go']);
  assert.deepEqual(filterFiles(['./a.go'], ['a.go']), ['./a.go']);
});
