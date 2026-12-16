// The large project, made the same way on every run: a pnpm workspace of a few thousand files.
// Three apps (web, admin, api), four packages (ui, utils, billing, db), a Go service with its
// own go.mod, and 106 numbered SQL migrations under db/migrations/.
//
// Nothing is installed, so the packages that have tests keep them in plain JavaScript, and
// scripts/run-tests.mjs runs them with `node --test`.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const MIGRATIONS = 106; // the next free migration number is 0107

const pad = (n, w = 4) => String(n).padStart(w, '0');
const WORDS = ['order', 'invoice', 'refund', 'customer', 'product', 'cart', 'shipment', 'coupon', 'report', 'account', 'payout', 'ledger', 'review', 'search', 'stock', 'price', 'tax', 'address', 'session', 'audit'];
const KINDS = ['list', 'detail', 'form', 'table', 'card', 'panel', 'summary', 'filter', 'badge', 'dialog'];
const name = (i) => `${WORDS[i % WORDS.length]}-${KINDS[Math.floor(i / WORDS.length) % KINDS.length]}-${pad(i, 3)}`;
const pascal = (s) => s.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase());
const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

function component(app, i) {
  const n = name(i);
  return `// ${app}: the ${n.replace(/-\d+$/, '').replace(/-/g, ' ')} view.
import { formatMoney } from '@acme/utils';

export interface ${pascal(n)}Props {
  title: string;
  amountMinor: number;
}

export function ${pascal(n)}({ title, amountMinor }: ${pascal(n)}Props) {
  return \`\${title}: \${formatMoney(amountMinor, 'USD')}\`;
}
`;
}

function route(i) {
  const n = name(i);
  return `// api: the ${n.replace(/-\d+$/, '').replace(/-/g, ' ')} route.
import { query } from '@acme/db';

export async function ${camel(n)}(id: string) {
  return query('select * from ${WORDS[i % WORDS.length]}s where id = $1', [id]);
}
`;
}

function goFile(pkg, i) {
  const fn = pascal(name(i)).replace(/\d+$/, '') + i;
  return `package ${pkg}

// ${fn} returns the amount in minor units for one ${WORDS[i % WORDS.length]}.
func ${fn}(amount int64) int64 {
\treturn amount * ${(i % 7) + 1}
}
`;
}

const UTILS = {
  'format-money': [
    `/** Minor units (cents) as "USD 12.34". */
export function formatMoney(minor, currency) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return \`\${sign}\${currency} \${Math.floor(abs / 100)}.\${String(abs % 100).padStart(2, '0')}\`;
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney } from '../src/format-money.js';

test('money is shown from minor units', () => {
  assert.equal(formatMoney(1234, 'USD'), 'USD 12.34');
  assert.equal(formatMoney(-5, 'EUR'), '-EUR 0.05');
});
`,
  ],
  'chunk': [
    `export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk } from '../src/chunk.js';

test('a list is cut into pieces of a size', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
`,
  ],
  'slug': [
    `export function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slug } from '../src/slug.js';

test('a title becomes a slug', () => {
  assert.equal(slug('Refund Export, v2'), 'refund-export-v2');
});
`,
  ],
  'iso-day': [
    `export function isoDay(date) {
  return new Date(date).toISOString().slice(0, 10);
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isoDay } from '../src/iso-day.js';

test('a time becomes its UTC day', () => {
  assert.equal(isoDay('2026-12-15T23:59:59Z'), '2026-12-15');
});
`,
  ],
};

const BILLING = {
  refunds: [
    `/** A refund never exceeds what was charged. */
export function refundable(chargedMinor, refundedMinor) {
  return Math.max(0, chargedMinor - refundedMinor);
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refundable } from '../src/refunds.js';

test('what is left to refund', () => {
  assert.equal(refundable(1000, 300), 700);
  assert.equal(refundable(1000, 1200), 0);
});
`,
  ],
  invoices: [
    `export function invoiceNumber(year, n) {
  return \`INV-\${year}-\${String(n).padStart(6, '0')}\`;
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invoiceNumber } from '../src/invoices.js';

test('invoice numbers are padded', () => {
  assert.equal(invoiceNumber(2026, 42), 'INV-2026-000042');
});
`,
  ],
  tax: [
    `export function taxMinor(netMinor, ratePercent) {
  return Math.round((netMinor * ratePercent) / 100);
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taxMinor } from '../src/tax.js';

test('tax is rounded to the cent', () => {
  assert.equal(taxMinor(999, 20), 200);
});
`,
  ],
};

const DB = {
  query: [
    `/** Runs a query; the apps pass SQL and parameters, never strings built from input. */
export function query(sql, params = []) {
  return Promise.resolve({ sql, params, rows: [] });
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../src/query.js';

test('a query keeps its parameters apart from the SQL', async () => {
  const r = await query('select 1 where id = $1', ['x']);
  assert.deepEqual(r.params, ['x']);
});
`,
  ],
  'migration-name': [
    `export function migrationName(n, what) {
  return \`\${String(n).padStart(4, '0')}_\${what}.sql\`;
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrationName } from '../src/migration-name.js';

test('migrations are numbered with four digits', () => {
  assert.equal(migrationName(107, 'refund_exports'), '0107_refund_exports.sql');
});
`,
  ],
};

const UI_TESTED = {
  'class-names': [
    `export function classNames(...parts) {
  return parts.filter(Boolean).join(' ');
}
`,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classNames } from '../src/class-names.js';

test('class names skip empty parts', () => {
  assert.equal(classNames('a', false, 'b', null), 'a b');
});
`,
  ],
};

/** Runs every package's tests: packages/<name>/test/*.test.js, in a fixed order. */
export const RUN_TESTS = `// Runs the tests of every package with node --test, in a fixed order.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const files = [];
for (const pkg of readdirSync(join(root, 'packages')).sort()) {
  const dir = join(root, 'packages', pkg, 'test');
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir).sort()) if (f.endsWith('.test.js')) files.push(join(dir, f));
}
if (!files.length) {
  console.error('no tests found under packages/*/test');
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exitCode = r.status ?? 1;
`;

/** Write the project into `dir`. Returns { files }: how many files it wrote. */
export function generate(dir) {
  let n = 0;
  const put = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
    n += 1;
  };
  const pkg = (rel, body) => put(rel, JSON.stringify(body, null, 2) + '\n');

  pkg('package.json', {
    name: 'acme-platform',
    private: true,
    packageManager: 'pnpm@9.12.0',
    engines: { node: '>=20' },
    scripts: { test: 'pnpm -r test', lint: 'pnpm -r lint', build: 'pnpm -r build' },
    devDependencies: { typescript: '^5.6.0' },
  });
  put('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
  put('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n  .: {}\n");
  put('.nvmrc', '22\n');
  put('.gitignore', 'node_modules/\ndist/\n.env\n');
  put('README.md', '# acme-platform\n\nThe shop: web, admin and api apps, shared packages, and the billing service in Go.\n');
  put('tsconfig.base.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true } }, null, 2) + '\n');
  put('.github/workflows/ci.yml', 'name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: pnpm/action-setup@v4\n      - run: pnpm install --frozen-lockfile\n      - run: pnpm test\n');
  put('scripts/run-tests.mjs', RUN_TESTS);

  // apps: many small views and routes
  const apps = { web: 1500, admin: 600 };
  for (const [app, count] of Object.entries(apps)) {
    pkg(`apps/${app}/package.json`, { name: `@acme/${app}`, private: true, type: 'module', scripts: { build: 'tsc -p .', test: 'node --test' }, dependencies: { '@acme/utils': 'workspace:*', '@acme/ui': 'workspace:*', react: '^18.3.0', next: '^14.2.0' } });
    put(`apps/${app}/tsconfig.json`, '{ "extends": "../../tsconfig.base.json" }\n');
    for (let i = 0; i < count; i += 1) {
      const area = WORDS[i % WORDS.length];
      put(`apps/${app}/src/${i % 3 === 0 ? 'pages' : 'components'}/${area}/${name(i)}.tsx`, component(app, i));
    }
  }
  pkg('apps/api/package.json', { name: '@acme/api', private: true, type: 'module', scripts: { build: 'tsc -p .', test: 'node --test' }, dependencies: { '@acme/db': 'workspace:*', fastify: '^4.28.0', pg: '^8.12.0' } });
  put('apps/api/tsconfig.json', '{ "extends": "../../tsconfig.base.json" }\n');
  for (let i = 0; i < 500; i += 1) put(`apps/api/src/routes/${WORDS[i % WORDS.length]}/${name(i)}.ts`, route(i));

  // packages: ui (views, one tested helper), utils, billing and db (tested)
  pkg('packages/ui/package.json', { name: '@acme/ui', private: true, type: 'module', main: 'src/index.js', scripts: { test: 'node --test' } });
  for (let i = 0; i < 500; i += 1) put(`packages/ui/src/${KINDS[i % KINDS.length]}/${name(i)}.tsx`, component('ui', i));
  const tested = { utils: UTILS, billing: BILLING, db: DB, ui: UI_TESTED };
  for (const [p, mods] of Object.entries(tested)) {
    if (p !== 'ui') pkg(`packages/${p}/package.json`, { name: `@acme/${p}`, private: true, type: 'module', main: 'src/index.js', scripts: { test: 'node --test' } });
    const names = Object.keys(mods);
    for (const [m, [src, test]] of Object.entries(mods)) {
      put(`packages/${p}/src/${m}.js`, src);
      put(`packages/${p}/test/${m}.test.js`, test);
    }
    put(`packages/${p}/src/index.js`, names.map((m) => `export * from './${m}.js';`).join('\n') + '\n');
  }
  for (let i = 0; i < 150; i += 1) put(`packages/utils/src/constants/${name(i)}.js`, `export const ${camel(name(i))} = ${i};\n`);

  // the Go billing service, with its own go.mod
  put('services/billing-go/go.mod', 'module github.com/acme/platform/services/billing-go\n\ngo 1.22\n');
  put('services/billing-go/main.go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("billing")\n}\n');
  for (let i = 0; i < 200; i += 1) put(`services/billing-go/internal/${['charges', 'payouts', 'ledger', 'tax'][i % 4]}/${name(i).replace(/-/g, '_')}.go`, goFile(['charges', 'payouts', 'ledger', 'tax'][i % 4], i));

  // migrations
  for (let i = 1; i <= MIGRATIONS; i += 1) put(`db/migrations/${pad(i)}_${WORDS[i % WORDS.length]}_${KINDS[i % KINDS.length]}.sql`, `-- migration ${i}\nALTER TABLE ${WORDS[i % WORDS.length]}s ADD COLUMN IF NOT EXISTS c${i} integer;\n`);
  return { files: n };
}
