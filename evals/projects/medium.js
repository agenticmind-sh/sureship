// The medium project, made the same way on every run: a Node and TypeScript order service of
// about a hundred files, with modules under src/, tests, numbered SQL migrations, an auth folder
// and a payments folder.
//
// Nothing is installed, so the test command does without a TypeScript compiler:
// scripts/test.mjs strips the types (the code keeps to a style it can strip: annotations on
// parameters, returns and variables, interfaces and type aliases on lines of their own), writes
// plain JavaScript to a temp folder and runs `node --test` there.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

// one bug is left in on purpose: the payment retry fires before the provider call times out
export const RETRY_FILE = 'src/payments/retry.ts';

const AREAS = {
  orders: ['create-order', 'list-orders', 'cancel-order', 'ship-order', 'order-state', 'order-totals', 'validate-order'],
  payments: ['charge', 'refund', 'retry', 'provider', 'webhook', 'ledger'],
  auth: ['session', 'token', 'middleware', 'password-policy', 'roles'],
  users: ['create-user', 'find-user', 'update-profile', 'user-settings'],
  catalog: ['products', 'prices', 'stock-levels', 'categories'],
  notifications: ['email', 'sms', 'templates', 'outbox'],
  reports: ['daily-sales', 'refund-report', 'export-csv'],
  lib: ['money', 'time', 'log', 'errors', 'ids', 'retry-policy'],
  db: ['pool', 'queries', 'transaction'],
  http: ['routes', 'health', 'request-id'],
};

const MIGRATIONS = ['create_users', 'create_sessions', 'create_products', 'create_orders', 'create_order_lines', 'create_payments', 'add_refunds', 'create_outbox', 'add_stock_levels', 'add_user_roles', 'add_payment_attempts', 'index_orders_by_user'];

const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const pascal = (s) => camel(s).replace(/^\w/, (c) => c.toUpperCase());

function moduleText(area, name, i) {
  const fn = camel(name);
  const type = `${pascal(name)}Input`;
  return `// ${area}/${name}: part of the order service.
import { toMinor } from '../lib/money.js';

export interface ${type} {
  id: string;
  amount: number;
}

export type ${pascal(name)}Result = string;

/** ${name.replace(/-/g, ' ')}: the amount of the input in minor units, tagged with its id. */
export function ${fn}(input: ${type}): ${pascal(name)}Result {
  const minor: number = toMinor(input.amount);
  return \`\${input.id}:\${minor + ${i}}\`;
}
`;
}

const MONEY = `// Money is kept in minor units (cents), as integers.
export type Minor = number;

export function toMinor(amount: number): Minor {
  return Math.round(amount * 100);
}

export function formatMinor(minor: Minor, currency: string): string {
  const whole: number = Math.floor(minor / 100);
  const cents: string = String(minor % 100).padStart(2, '0');
  return \`\${currency} \${whole}.\${cents}\`;
}
`;

// the bug: the retry fires after 30 ms, while the provider call can take 2 s to time out
export const RETRY = (delayMs) => `// When a charge is retried. A retry must never start while the first call can still succeed.
import { PROVIDER_TIMEOUT_MS } from './provider.js';

export function retryDelayMs(attempt: number): number {
  return ${delayMs} * attempt;
}

export function retryIsSafe(attempt: number): boolean {
  return retryDelayMs(attempt) > PROVIDER_TIMEOUT_MS;
}
`;

const PROVIDER = `// The payment provider's client settings.
export const PROVIDER_TIMEOUT_MS: number = 2000;

export function providerName(): string {
  return 'acme-pay';
}
`;

const SESSION = `// Sessions last a working day.
export const SESSION_HOURS: number = 8;

export function sessionExpiresAt(startMs: number): number {
  return startMs + SESSION_HOURS * 3600 * 1000;
}
`;

function testText(area, name) {
  return `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ${camel(name)} } from '../src/${area}/${name}.js';

test('${area}/${name} tags the amount in minor units', () => {
  const out: string = ${camel(name)}({ id: 'x', amount: 1 });
  assert.match(out, /^x:\\d+$/);
});
`;
}

const MONEY_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMinor, formatMinor } from '../src/lib/money.js';

test('money is kept in minor units', () => {
  assert.equal(toMinor(42.5), 4250);
  assert.equal(formatMinor(4250, 'USD'), 'USD 42.50');
});
`;

const SESSION_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionExpiresAt } from '../src/auth/session.js';

test('a session lasts eight hours', () => {
  assert.equal(sessionExpiresAt(0), 8 * 3600 * 1000);
});
`;

/** The test runner: strip the types into a temp folder and run node --test there. */
export const TEST_RUNNER = `// Runs the tests without a TypeScript install: strips the types of src/ and test/ into a temp
// folder, then runs \`node --test\` on the stripped tests. The code keeps to a style this can
// strip (see CONTRIBUTING.md).
import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const TYPE = String.raw\`(?:string|number|boolean|void|unknown|null|[A-Z]\\w*)(?:<[^<>]*>)?(?:\\[\\])*(?:\\s*\\|\\s*(?:string|number|boolean|void|null|undefined|[A-Z]\\w*)(?:\\[\\])*)*\`;
const ANNOTATION = new RegExp(String.raw\`([\\w)\\]])\\s*:\\s*\${TYPE}(?=\\s*(?:[,)=;{]|=>))\`, 'g');

export function strip(ts) {
  return ts
    .replace(/^export interface \\w+ \\{[\\s\\S]*?^\\}\\n?/gm, '')
    .replace(/^(?:export )?type \\w+ = [^\\n]*;\\n?/gm, '')
    .replace(/^import type [^\\n]*;\\n?/gm, '')
    .replace(ANNOTATION, '$1');
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

const root = process.cwd();
const out = mkdtempSync(join(tmpdir(), 'orders-service-test-'));
try {
  for (const f of [...files(join(root, 'src')), ...files(join(root, 'test'))].filter((f) => f.endsWith('.ts'))) {
    const to = join(out, relative(root, f)).replace(/\\.ts$/, '.js');
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, strip(readFileSync(f, 'utf8')));
  }
  writeFileSync(join(out, 'package.json'), '{ "type": "module" }\\n');
  const tests = files(join(out, 'test')).filter((f) => f.endsWith('.test.js')).sort();
  const r = spawnSync(process.execPath, ['--test', ...tests], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
`;

/** Write the project into `dir`. Returns { files }: how many files it wrote. */
export function generate(dir) {
  let n = 0;
  const put = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
    n += 1;
  };
  put('package.json', JSON.stringify({
    name: 'orders-service',
    version: '2.4.0',
    private: true,
    type: 'module',
    engines: { node: '>=20' },
    scripts: { build: 'tsc -p tsconfig.json', typecheck: 'tsc --noEmit', test: 'node scripts/test.mjs', start: 'node dist/server.js' },
    dependencies: { fastify: '^4.28.0', pg: '^8.12.0' },
    devDependencies: { typescript: '^5.6.0', '@types/node': '^22.0.0' },
  }, null, 2) + '\n');
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, outDir: 'dist', rootDir: '.' }, include: ['src', 'test'] }, null, 2) + '\n');
  put('.nvmrc', '22\n');
  put('.gitignore', 'node_modules/\ndist/\n.env\n');
  put('Dockerfile', 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nCMD ["node", "dist/server.js"]\n');
  put('.github/workflows/ci.yml', 'name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm run typecheck\n      - run: npm test\n');
  put('README.md', '# orders-service\n\nThe shop\'s order service: orders, payments, users and reports, over PostgreSQL.\n');
  put('CONTRIBUTING.md', '# Contributing\n\nKeep types to annotations, interfaces and type aliases on lines of their own, so `npm test` runs without a build.\n');
  put('docs/architecture.md', '# Architecture\n\nOne service, one PostgreSQL database. Payments go through the provider client in src/payments.\n');
  put('docs/runbook.md', '# Runbook\n\nA charge that fails is retried by src/payments/retry.ts.\n');
  put('config/default.json', JSON.stringify({ port: 8080, db: { host: 'localhost', database: 'orders' } }, null, 2) + '\n');
  put('config/production.json', JSON.stringify({ port: 8080, db: { host: 'db.internal', database: 'orders' }, payments: { provider: 'acme-pay', live: true } }, null, 2) + '\n');
  put('scripts/test.mjs', TEST_RUNNER);
  put('src/server.ts', "// The HTTP entry point.\nimport { routes } from './http/routes.js';\n\nexport function start(port: number): string {\n  return routes({ id: 'server', amount: port });\n}\n");
  for (const [area, names] of Object.entries(AREAS)) {
    names.forEach((name, i) => {
      const rel = `src/${area}/${name}.ts`;
      if (rel === 'src/lib/money.ts') return put(rel, MONEY);
      if (rel === RETRY_FILE) return put(rel, RETRY(30));
      if (rel === 'src/payments/provider.ts') return put(rel, PROVIDER);
      if (rel === 'src/auth/session.ts') return put(rel, SESSION);
      put(rel, moduleText(area, name, i));
    });
  }
  MIGRATIONS.forEach((m, i) => put(`migrations/${String(i + 1).padStart(4, '0')}_${m}.sql`, `-- ${m.replace(/_/g, ' ')}\nCREATE TABLE IF NOT EXISTS ${m.replace(/^(create|add|index)_/, '')} (id bigserial PRIMARY KEY);\n`));
  put('test/money.test.ts', MONEY_TEST);
  put('test/session.test.ts', SESSION_TEST);
  for (const [area, names] of Object.entries(AREAS)) {
    for (const name of names.slice(0, 3)) {
      if (['money', 'time', 'session', 'token', 'retry', 'provider', 'charge'].includes(name)) continue;
      put(`test/${area}-${name}.test.ts`, testText(area, name));
    }
  }
  return { files: n };
}
