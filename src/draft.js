// Draft the house rules of a project that already has code (`sureship init --from-code`).
// It reads what is there: the stack and its tools, how files and code are named, the folders,
// how migrations are made, the CI and the brand files. Everything it writes is a draft that
// a person reads and confirms. Where the code can't answer, it leaves a line to fill in.

import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { detect } from './detect.js';
import { tryGit } from './git.js';
import { NO_BRAND, TO_FILL } from './rules.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.cache', 'coverage', '.turbo', '.sureship', '.idea', '.vscode']);
const MAX_FILES = 20000;
const MAX_READ = 200 * 1024;

/** Every file in the project, as paths with forward slashes: git's list when root is a repo, else a walk. */
export function listProjectFiles(root) {
  const top = tryGit(['rev-parse', '--show-toplevel'], root);
  if (top && samePath(top, root)) {
    const out = tryGit(['ls-files', '-co', '--exclude-standard', '-z'], root);
    if (out != null) {
      return out
        .split('\0')
        .filter(Boolean)
        .filter((f) => !f.split('/').some((p) => SKIP_DIRS.has(p)))
        .slice(0, MAX_FILES);
    }
  }
  const files = [];
  const walk = (rel) => {
    if (files.length >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else if (e.isFile()) files.push(p);
    }
  };
  walk('');
  return files.slice(0, MAX_FILES);
}

function samePath(a, b) {
  try {
    return lstatSync(a).ino === lstatSync(b).ino && lstatSync(a).dev === lstatSync(b).dev;
  } catch {
    return a === b;
  }
}

function read(root, rel) {
  try {
    const file = join(root, rel);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_READ) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(root, rel) {
  const t = read(root, rel);
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

// ---- naming ---------------------------------------------------------------------

/** The case style of a name, or null when one word can't tell (index, main, utils). */
export function caseOf(name) {
  if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(name)) return 'kebab-case';
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(name)) return 'snake_case';
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(name)) return 'UPPER_SNAKE_CASE';
  if (/^[A-Z][a-z0-9]+([A-Z][a-z0-9]*)*$/.test(name)) return 'PascalCase';
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(name)) return 'camelCase';
  return null;
}

const LANGS = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.go': 'Go',
  '.rs': 'Rust',
  '.rb': 'Ruby',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.php': 'PHP',
  '.cs': 'C#',
  '.swift': 'Swift',
  '.dart': 'Dart',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
};

/** The file's name without its extensions or test markers: user-profile.test.ts → user-profile. */
function stem(path) {
  let s = basename(path).replace(/\..*$/, '');
  s = s.replace(/^test_/, '').replace(/_test$/, '').replace(/_spec$/, '');
  return s;
}

function majority(counts) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((n, [, c]) => n + c, 0);
  if (!total) return null;
  const [style, n] = entries[0];
  if (entries[1] && entries[1][1] === n) return { style: null, n, total };
  return { style, n, total };
}

const IDENT = {
  JavaScript: [
    ['functions and variables', /(?:^|[\s;(])(?:function\s*\*?\s*|const\s+|let\s+|var\s+)([A-Za-z_$][\w$]*)/g],
    ['classes and types', /(?:^|\s)(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g],
  ],
  Python: [
    ['functions and variables', /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm],
    ['classes', /^\s*class\s+([A-Za-z_]\w*)/gm],
  ],
  Go: [
    ['functions', /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm],
    ['types', /^type\s+([A-Za-z_]\w*)/gm],
  ],
  Rust: [
    ['functions', /\bfn\s+([A-Za-z_]\w*)/g],
    ['types', /\b(?:struct|enum|trait)\s+([A-Za-z_]\w*)/g],
  ],
  Ruby: [
    ['methods', /^\s*def\s+(?:self\.)?([A-Za-z_]\w*)/gm],
    ['classes', /^\s*(?:class|module)\s+([A-Za-z_]\w*)/gm],
  ],
};
IDENT.TypeScript = IDENT.JavaScript;

/** How files, folders and code are named, measured from the code. Returns { lines, styles }. */
export function draftNaming(root, files) {
  const byExt = {};
  const dirs = {};
  const seenDirs = new Set();
  for (const f of files) {
    const ext = extname(f).toLowerCase();
    if (!LANGS[ext]) continue;
    const c = caseOf(stem(f));
    if (c) (byExt[ext] ||= {})[c] = (byExt[ext][c] || 0) + 1;
    (byExt[ext] ||= {});
    const parts = f.split('/').slice(0, -1);
    for (let i = 0; i < parts.length; i++) {
      const d = parts[i];
      const at = parts.slice(0, i + 1).join('/');
      if (seenDirs.has(at)) continue; // count each folder once, not once per file in it
      seenDirs.add(at);
      if (d.startsWith('.') || d.startsWith('_') || SKIP_DIRS.has(d)) continue;
      const dc = caseOf(d);
      if (dc) dirs[dc] = (dirs[dc] || 0) + 1;
    }
  }
  const lines = [];
  const styles = {};
  const order = Object.keys(byExt).sort((a, b) => sum(byExt[b]) - sum(byExt[a]) || a.localeCompare(b));
  for (const ext of order) {
    const m = majority(byExt[ext]);
    if (!m) continue;
    const fits = (f) => extname(f).toLowerCase() === ext && caseOf(stem(f)) === m.style;
    const example = files.find((f) => fits(f) && !/(^|[._/-])(test|spec)([._-]|$)/i.test(basename(f))) || files.find(fits);
    if (m.style) {
      styles[ext] = m.style;
      lines.push(`- ${ext} files: ${m.style} (${m.n} of ${m.total} with more than one word${example ? `, such as ${basename(example)}` : ''})`);
    } else lines.push(`- ${ext} files: no single style (${Object.entries(byExt[ext]).map(([s, n]) => `${n} ${s}`).join(', ')})`);
  }
  const d = majority(dirs);
  if (d?.style) {
    styles.folders = d.style;
    lines.push(`- Folders: ${d.style} (${d.n} of ${d.total} with more than one word)`);
  }
  // names inside the code, from a sample of each language's files
  const langs = [...new Set(order.map((e) => LANGS[e]))];
  for (const lang of langs) {
    const kinds = IDENT[lang];
    if (!kinds) continue;
    const sample = files.filter((f) => LANGS[extname(f).toLowerCase()] === lang && !/\.d\.ts$/.test(f)).slice(0, 200);
    for (const [kind, re] of kinds) {
      const counts = {};
      for (const f of sample) {
        const text = read(root, f);
        if (!text) continue;
        for (const m of text.matchAll(re)) {
          const c = caseOf(m[1].replace(/^_+/, ''));
          if (c && c !== 'UPPER_SNAKE_CASE') counts[c] = (counts[c] || 0) + 1;
        }
      }
      let m = majority(counts);
      if (lang === 'Go' && kind === 'functions' && m && !counts.snake_case) m = { style: 'PascalCase when exported, camelCase otherwise', n: m.total, total: m.total };
      if (m?.style) {
        styles[`${lang}:${kind}`] = m.style;
        lines.push(`- ${lang} ${kind}: ${m.style} (${m.n} of ${m.total} names with more than one word)`);
      }
    }
  }
  if (!lines.length) lines.push(`- ${TO_FILL}: no source files with clear names were found. Say how files and code are named.`);
  return { lines, styles };
}

const sum = (o) => Object.values(o).reduce((n, c) => n + c, 0);

// ---- stack ----------------------------------------------------------------------

const NODE_FRAMEWORKS = [
  ['next', 'Next.js'],
  ['nuxt', 'Nuxt'],
  ['@remix-run/node', 'Remix'],
  ['astro', 'Astro'],
  ['@sveltejs/kit', 'SvelteKit'],
  ['react', 'React'],
  ['vue', 'Vue'],
  ['svelte', 'Svelte'],
  ['@angular/core', 'Angular'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['@nestjs/core', 'NestJS'],
  ['hono', 'Hono'],
  ['koa', 'Koa'],
  ['tailwindcss', 'Tailwind CSS'],
  ['react-native', 'React Native'],
  ['expo', 'Expo'],
  ['electron', 'Electron'],
];
const NODE_DATA = [
  ['prisma', 'Prisma'],
  ['@prisma/client', 'Prisma'],
  ['drizzle-orm', 'Drizzle'],
  ['pg', 'PostgreSQL (pg)'],
  ['postgres', 'PostgreSQL (postgres.js)'],
  ['mysql2', 'MySQL'],
  ['better-sqlite3', 'SQLite'],
  ['mongoose', 'MongoDB (Mongoose)'],
  ['mongodb', 'MongoDB'],
  ['redis', 'Redis'],
  ['ioredis', 'Redis'],
  ['typeorm', 'TypeORM'],
  ['sequelize', 'Sequelize'],
  ['knex', 'Knex'],
  ['@supabase/supabase-js', 'Supabase'],
];
const PY_FRAMEWORKS = [
  ['django', 'Django'],
  ['flask', 'Flask'],
  ['fastapi', 'FastAPI'],
  ['starlette', 'Starlette'],
];
const PY_DATA = [
  ['sqlalchemy', 'SQLAlchemy'],
  ['alembic', 'Alembic'],
  ['psycopg', 'PostgreSQL (psycopg)'],
  ['psycopg2', 'PostgreSQL (psycopg2)'],
  ['asyncpg', 'PostgreSQL (asyncpg)'],
  ['pymongo', 'MongoDB'],
  ['redis', 'Redis'],
];
const GO_FRAMEWORKS = [
  ['github.com/gin-gonic/gin', 'Gin'],
  ['github.com/labstack/echo', 'Echo'],
  ['github.com/go-chi/chi', 'chi'],
  ['github.com/gofiber/fiber', 'Fiber'],
];
const GO_DATA = [
  ['github.com/jackc/pgx', 'PostgreSQL (pgx)'],
  ['github.com/lib/pq', 'PostgreSQL (lib/pq)'],
  ['gorm.io/gorm', 'GORM'],
  ['github.com/go-sql-driver/mysql', 'MySQL'],
  ['github.com/mattn/go-sqlite3', 'SQLite'],
  ['go.mongodb.org/mongo-driver', 'MongoDB'],
  ['github.com/redis/go-redis', 'Redis'],
];

function pythonDeps(root) {
  const text = [read(root, 'pyproject.toml'), read(root, 'requirements.txt'), read(root, 'setup.py')].filter(Boolean).join('\n').toLowerCase();
  return (name) => new RegExp(`(^|[\\s"'\\[,])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([\\s"'\\]<>=~!;,\\[]|$)`, 'm').test(text);
}

const unique = (xs) => [...new Set(xs)];

export function draftStack(root, files) {
  const found = detect(root);
  const lines = [];
  const langCount = {};
  for (const f of files) {
    const l = LANGS[extname(f).toLowerCase()];
    if (l) langCount[l] = (langCount[l] || 0) + 1;
  }
  const langs = Object.entries(langCount).sort((a, b) => b[1] - a[1]).filter(([, n], i, all) => i === 0 || n >= 3 || n >= all[0][1] * 0.05);
  lines.push(`- Languages: ${langs.length ? langs.map(([l, n]) => `${l} (${n} file${n === 1 ? '' : 's'})`).join(', ') : `${TO_FILL}: no source files found`}`);
  const frameworks = [];
  const data = [];
  const versions = [];
  const pkg = readJson(root, 'package.json');
  if (pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const [d, name] of NODE_FRAMEWORKS) if (deps[d]) frameworks.push(name);
    for (const [d, name] of NODE_DATA) if (deps[d]) data.push(name);
    const nvm = read(root, '.nvmrc') || read(root, '.node-version');
    if (nvm?.trim()) versions.push(`Node ${nvm.trim().replace(/^v/, '')} (from ${read(root, '.nvmrc') ? '.nvmrc' : '.node-version'})`);
    else if (pkg.engines?.node) versions.push(`Node ${pkg.engines.node} (from package.json engines)`);
  }
  if (found.stacks.some((s) => s.startsWith('python'))) {
    const has = pythonDeps(root);
    for (const [d, name] of PY_FRAMEWORKS) if (has(d)) frameworks.push(name);
    for (const [d, name] of PY_DATA) if (has(d)) data.push(name);
    const req = /requires-python\s*=\s*["']([^"']+)["']/.exec(read(root, 'pyproject.toml') || '');
    if (req) versions.push(`Python ${req[1]} (from pyproject.toml)`);
    else if (read(root, '.python-version')?.trim()) versions.push(`Python ${read(root, '.python-version').trim()} (from .python-version)`);
  }
  const gomod = read(root, 'go.mod');
  if (gomod) {
    for (const [d, name] of GO_FRAMEWORKS) if (gomod.includes(d)) frameworks.push(name);
    for (const [d, name] of GO_DATA) if (gomod.includes(d)) data.push(name);
    const v = /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(gomod);
    if (v) versions.push(`Go ${v[1]} (from go.mod)`);
  }
  if (found.stacks.length) lines.push(`- Tools: ${found.stacks.join(', ')}${versions.length ? `; ${versions.join(', ')}` : ''}`);
  if (frameworks.length) lines.push(`- Frameworks: ${unique(frameworks).join(', ')}`);
  lines.push(`- Database: ${data.length ? unique(data).join(', ') : 'none found in the dependencies'}`);
  if (found.gates.length) lines.push(`- Build and test: ${found.gates.map((g) => `\`${g.run}\``).join(', ')}`);
  const ci = [];
  const workflows = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  if (workflows.length) ci.push(`GitHub Actions (${workflows.map((f) => basename(f)).join(', ')})`);
  if (files.includes('.gitlab-ci.yml')) ci.push('GitLab CI (.gitlab-ci.yml)');
  if (files.some((f) => f.startsWith('.circleci/'))) ci.push('CircleCI (.circleci/)');
  if (files.includes('Jenkinsfile')) ci.push('Jenkins (Jenkinsfile)');
  if (files.includes('bitbucket-pipelines.yml')) ci.push('Bitbucket Pipelines');
  lines.push(`- CI: ${ci.length ? ci.join(', ') : 'none found'}`);
  const run = [];
  if (files.some((f) => /(^|\/)Dockerfile$/.test(f))) run.push('Docker (Dockerfile)');
  if (files.some((f) => /^(docker-)?compose\.ya?ml$|^docker-compose\.ya?ml$/.test(f))) run.push('Docker Compose');
  if (files.includes('fly.toml')) run.push('Fly.io (fly.toml)');
  if (files.includes('vercel.json')) run.push('Vercel (vercel.json)');
  if (files.includes('netlify.toml')) run.push('Netlify (netlify.toml)');
  if (files.includes('render.yaml')) run.push('Render (render.yaml)');
  if (files.includes('Procfile')) run.push('a Procfile host');
  if (files.includes('app.yaml')) run.push('App Engine (app.yaml)');
  if (files.includes('wrangler.toml')) run.push('Cloudflare Workers (wrangler.toml)');
  lines.push(`- Runs on: ${run.length ? run.join(', ') : `${TO_FILL}: no deploy files found. Say where it runs.`}`);
  lines.push(`- Track: ${TO_FILL}: Lite (side project), Standard (team product) or Program (large system)`);
  return { lines, languages: langs.map(([l]) => l), frameworks: unique(frameworks), data: unique(data), stacks: found.stacks };
}

// ---- folders --------------------------------------------------------------------

const ROLES = {
  src: 'source code',
  lib: 'library code',
  app: 'the application',
  pages: 'pages (routes)',
  components: 'UI components',
  public: 'static files served as they are',
  static: 'static files',
  assets: 'images, fonts and other assets',
  styles: 'styles',
  test: 'tests',
  tests: 'tests',
  __tests__: 'tests',
  spec: 'tests',
  e2e: 'end-to-end tests',
  docs: 'documentation',
  scripts: 'scripts and one-off tools',
  bin: 'command-line entry points',
  cmd: 'programs (one folder per binary)',
  internal: 'code only this project may import',
  pkg: 'code other projects may import',
  api: 'the API',
  server: 'server code',
  client: 'client code',
  config: 'configuration',
  migrations: 'database migrations',
  db: 'database schema and migrations',
  prisma: 'the Prisma schema and migrations',
  examples: 'examples',
  packages: 'workspace packages',
  apps: 'workspace apps',
  infra: 'infrastructure',
  deploy: 'deployment files',
  '.github': 'GitHub workflows and templates',
};

export function draftFolders(files) {
  const top = {};
  const under = {};
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length < 2) continue;
    top[parts[0]] = (top[parts[0]] || 0) + 1;
    if (['src', 'app', 'lib'].includes(parts[0]) && parts.length > 2) {
      const k = `${parts[0]}/${parts[1]}`;
      under[k] = (under[k] || 0) + 1;
    }
  }
  const lines = [];
  for (const d of Object.keys(top).sort()) {
    if (d.startsWith('.') && d !== '.github') continue;
    lines.push(`- \`${d}/\`: ${ROLES[d] || 'files'} (${top[d]} file${top[d] === 1 ? '' : 's'})`);
    for (const k of Object.keys(under).filter((u) => u.startsWith(`${d}/`)).sort().slice(0, 12)) {
      const role = ROLES[k.split('/')[1]];
      lines.push(`  - \`${k}/\`: ${role || 'files'} (${under[k]} file${under[k] === 1 ? '' : 's'})`);
    }
  }
  if (!lines.length) lines.push(`- ${TO_FILL}: every file is at the top level. Say where new code goes.`);
  return { lines };
}

// ---- migrations -----------------------------------------------------------------

export function draftMigrations(files, stackInfo = {}) {
  const has = (re) => files.some((f) => re.test(f));
  const tool = [];
  if (has(/(^|\/)prisma\/migrations\//)) tool.push('Prisma Migrate: one migration per change in prisma/migrations/, made with `prisma migrate dev`.');
  else if (has(/(^|\/)schema\.prisma$/)) tool.push('Prisma: the schema is in schema.prisma; no migrations folder was found.');
  if (has(/(^|\/)drizzle\/.*\.sql$/) || has(/(^|\/)drizzle\.config\.[jt]s$/)) tool.push('Drizzle Kit: migrations made with `drizzle-kit generate`.');
  if (has(/(^|\/)alembic\.ini$/) || has(/(^|\/)alembic\/versions\//)) tool.push('Alembic: one revision per change, made with `alembic revision`.');
  if (has(/(^|\/)db\/migrate\/\d+_\w+\.rb$/)) tool.push('Rails migrations in db/migrate/, made with `rails generate migration`.');
  if (has(/(^|\/)migrations\/\d{4}_\w+\.py$/)) tool.push('Django migrations, made with `makemigrations`.');
  if (has(/\.up\.sql$/)) tool.push('Up and down SQL files (golang-migrate style), one pair per change.');
  else {
    const sql = files.filter((f) => /(^|\/)migrations?\/[^/]*\d+[^/]*\.sql$/.test(f));
    if (sql.length && !tool.some((t) => /Prisma|Drizzle/.test(t))) {
      const dir = sql[0].replace(/\/[^/]+$/, '/');
      tool.push(`Numbered SQL files in ${dir}, one per change (${sql.length} so far, such as ${basename(sql[0])}).`);
    }
  }
  if (has(/(^|\/)knexfile\.[jt]s$/)) tool.push('Knex migrations, made with `knex migrate:make`.');
  if (tool.length) return { lines: [...tool.map((t) => `- ${t}`), '- A merged migration is never edited; a new one fixes it.'], found: true };
  const db = (stackInfo.data || []).length;
  return {
    lines: [`- ${TO_FILL}: no migrations were found${db ? `, though the code uses ${stackInfo.data.join(', ')}` : ''}. Say how the schema changes, or write "None: the project has no database."`],
    found: false,
  };
}

// ---- brand ----------------------------------------------------------------------

const COLOR_VALUE = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|oklch\([^)]*\))/;
const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'inherit', 'initial', 'unset', '-apple-system', 'blinkmacsystemfont', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'segoe ui', 'roboto', 'helvetica', 'helvetica neue', 'arial', 'apple color emoji', 'segoe ui emoji', 'segoe ui symbol', 'noto color emoji', 'var']);

// Test files hold stand-in logos and colours, not the brand: a fixture logo or a snapshot's
// colours would read as the project's own. Skipped when any folder in the path is clearly a
// test folder, or the file is named as a test, story, fixture or mock. Each check is one
// anchored match or a fixed suffix, so a long name can't make it slow.
const NOT_BRAND_DIR = /^(e2e|tests?|__tests__|__mocks__|__snapshots__|__image_snapshots__|__fixtures__|spec|fixtures?|testdata|test-data|test_data|testutils?|test-utils|test_utils|test-helpers|testing|integration_test|androidTest|cypress|playwright|storybook|\.storybook|storybook-static|test-results|playwright-report|coverage|Preview Content)$/i;
const NOT_BRAND_FILE = /\.(test|spec|stories|story|fixture|mock)\.[^/]+$/i;
const testDir = (d) => NOT_BRAND_DIR.test(d) || d.endsWith('Tests') || d.toLowerCase().endsWith('-snapshots');
const folders = (f) => f.split('/').slice(0, -1);
export const notBrandSource = (f) => folders(f).some(testDir) || NOT_BRAND_FILE.test(f);

// Folders that may be product code (a Stories feature, a Book-a-demo route, design mocks) or may
// be samples: their files are kept, but read after everything else.
const MAYBE_SAMPLE_DIR = /^(stories|examples?|samples?|demos?|mocks?|specs)$/i;
const maybeSample = (f) => folders(f).some((d) => MAYBE_SAMPLE_DIR.test(d));
const samplesLast = (list) => [...list.filter((f) => !maybeSample(f)), ...list.filter(maybeSample)];

// Stylesheets are read in tiers, and the first value seen for a property name is the one kept,
// so the design tokens lead ahead of colours one screen sets for itself: (0) files named as the
// tokens or kept in a token folder, (1) a global stylesheet such as app/globals.css,
// (2) the rest, (3) anything in a folder that may hold samples. Tailwind configs are read with
// tier 0, after its stylesheets and before tier 1.
const TOKEN_NAME = /^(tokens?|themes?|variables|vars|colou?rs?|palette|brand|design-tokens)$/;
const TOKEN_DIR = /^(tokens|themes?|design-tokens|brand)$/i;
// Names only a global stylesheet has (Next's globals.css, Rails' application.css), at any depth.
const GLOBAL_NAME = /^(globals?|application)$/;
// Names a component's own stylesheet often has too (Avatar/index.css, Card/styles.module.css):
// global only at a package's top level or in a folder that holds the app's styles, and no
// more than three folders down.
const ENTRY_NAME = /^(index|app|main|base|root|styles?)$/;
const ENTRY_DIR = /^(src|app|styles?|css|scss|sass|assets|stylesheets|public|theme)$/i;
// In a monorepo each app or package has its own top level.
const PACKAGE_PREFIX = /^(apps|packages|libs)\/[^/]+\//;
const baseName = (f) => basename(f).replace(/^_/, '').replace(/\..*$/, '').toLowerCase();
function globalStylesheet(f) {
  const name = baseName(f);
  if (GLOBAL_NAME.test(name)) return true;
  if (!ENTRY_NAME.test(name)) return false;
  // `app` is also the root component's own stylesheet: Vite React's App.css, Angular's
  // app.component.scss or app.scss inside src/app/, Nx's app.module.css. Those style one
  // component, not the brand; SvelteKit's src/app.css and React Router's app/app.css stay global.
  if (name === 'app' && (/^App\./.test(basename(f)) || /\.(component|module)\./.test(basename(f)) || /(^|\/)src\/app\/app\.[^/]+$/.test(f))) return false;
  const dirs = folders(f.replace(PACKAGE_PREFIX, ''));
  return dirs.length === 0 || (dirs.length <= 3 && ENTRY_DIR.test(dirs[dirs.length - 1]));
}
export function styleTier(f) {
  if (maybeSample(f)) return 3;
  if (TOKEN_NAME.test(baseName(f)) || folders(f).some((d) => TOKEN_DIR.test(d))) return 0;
  if (globalStylesheet(f)) return 1;
  return 2;
}

export function draftBrand(root, allFiles) {
  const files = allFiles.filter((f) => !notBrandSource(f));
  const colors = new Map();
  const fonts = new Set();
  const styles = files.filter((f) => /\.(css|scss|sass|less)$/i.test(f));
  const styleFiles = [0, 1, 2, 3].flatMap((tier) => styles.filter((f) => styleTier(f) === tier)).slice(0, 100);
  const configFiles = samplesLast(files.filter((x) => /(^|\/)tailwind\.config\.(js|cjs|mjs|ts)$/.test(x)));
  const codeFiles = samplesLast(files.filter((x) => /\.(tsx?|jsx?|html|astro|vue|svelte)$/.test(x))).slice(0, 300);
  const fontFiles = samplesLast(files.filter((f) => /\.(woff2?|ttf|otf)$/i.test(f)));
  const readStyle = (f) => {
    const text = read(root, f);
    if (!text) return;
    // one custom property at a time, so a long or odd line can't make the match slow
    for (const m of text.matchAll(/(?<![\w-])(--[\w-]{1,80})[ \t]*:[ \t]*([^;}\n]{1,200})/g)) {
      if (!/(colou?r|brand|primary|secondary|accent|background|foreground|bg|fg|text|surface|muted)/i.test(m[1])) continue;
      const v = COLOR_VALUE.exec(m[2]);
      if (v && !colors.has(m[1]) && colors.size < 16) colors.set(m[1], `${v[1]} (${f})`);
    }
    for (const m of text.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) {
      for (const fam of m[1].split(',')) addFont(fonts, fam);
    }
  };
  const readConfig = (f) => {
    const text = read(root, f) || '';
    const block = /colors\s*:\s*\{([\s\S]*?)\n\s*\}/.exec(text);
    if (block) {
      for (const m of block[1].matchAll(/['"]?([\w-]+)['"]?\s*:\s*['"](#[0-9a-fA-F]{3,8})['"]/g)) {
        if (colors.size < 16 && !colors.has(m[1])) colors.set(m[1], `${m[2]} (${f})`);
      }
    }
    const ff = /fontFamily\s*:\s*\{([\s\S]*?)\n\s*\}/.exec(text);
    if (ff) for (const m of ff[1].matchAll(/\[\s*['"]([^'"]+)['"]/g)) addFont(fonts, m[1]);
  };
  // Two passes: the project's own files, then the folders that may hold samples, so a sample's
  // colours and fonts come after every one of the project's own. In the first pass a Tailwind
  // config's colours follow the token stylesheets and lead the global ones, so a screen's
  // colours can't crowd them out; samples have no token tier, so their configs come last.
  for (const sample of [false, true]) {
    const pass = (list) => list.filter((f) => maybeSample(f) === sample);
    const sheets = pass(styleFiles);
    const tokens = sheets.filter((f) => styleTier(f) === 0);
    for (const f of tokens) readStyle(f);
    if (!sample) for (const f of pass(configFiles)) readConfig(f);
    for (const f of sheets.filter((x) => styleTier(x) !== 0)) readStyle(f);
    if (sample) for (const f of pass(configFiles)) readConfig(f);
    for (const f of pass(codeFiles)) {
      const text = read(root, f);
      if (!text || !/next\/font|fonts\.googleapis/.test(text)) continue;
      for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]next\/font\/(?:google|local)['"]/g)) {
        for (const n of m[1].split(',')) addFont(fonts, n.trim().replace(/_/g, ' ').replace(/\s+as\s+.*/, ''));
      }
      for (const m of text.matchAll(/fonts\.googleapis\.com\/css2?\?([^"'\s>]+)/g)) {
        for (const fam of m[1].matchAll(/family=([^:&]+)/g)) addFont(fonts, decodeURIComponent(fam[1].replace(/\+/g, ' ')));
      }
    }
    for (const f of pass(fontFiles.slice(0, 20))) addFont(fonts, basename(f).replace(/\.[^.]+$/, '').replace(/[-_](regular|bold|italic|medium|light|semibold|black|thin|\d{3}|variable.*)$/i, '').replace(/[-_]/g, ' '));
  }
  const logos = samplesLast(files.filter((f) => /(^|\/)[^/]*(logo|brand|wordmark|logomark)[^/]*\.(svg|png|jpe?g|webp)$/i.test(f) || /(^|\/)(favicon\.(ico|svg|png)|apple-touch-icon[^/]*\.png|icon\.svg)$/i.test(f))).slice(0, 12);
  const lines = [];
  if (colors.size) lines.push(`- Colours: ${[...colors].map(([k, v]) => `\`${k}\` ${v}`).join('; ')}`);
  if (logos.length) lines.push(`- Logo files: ${logos.map((f) => `\`${f}\``).join(', ')}`);
  if (fonts.size) lines.push(`- Fonts: ${[...fonts].slice(0, 8).join(', ')}${fontFiles.length ? ` (font files in ${unique(fontFiles.map((f) => f.replace(/\/[^/]+$/, '/'))).slice(0, 3).join(', ')})` : ''}`);
  if (!lines.length) return { lines: [NO_BRAND], found: false };
  const missing = [!colors.size && 'colours', !logos.length && 'a logo', !fonts.size && 'fonts'].filter(Boolean);
  if (missing.length) lines.push(`- Not found: ${missing.join(', ')}. Make ${missing.length === 1 ? 'it' : 'them'} with a design tool, or write "none" if the project has none.`);
  return { lines, found: true };
}

function addFont(set, raw) {
  const name = String(raw).trim().replace(/^['"]|['"]$/g, '').trim();
  if (!name || name.startsWith('var(') || name.startsWith('$') || GENERIC_FONTS.has(name.toLowerCase()) || name.length > 40) return;
  set.add(name);
}

// ---- off-limits -----------------------------------------------------------------

export function draftOffLimits(files, { migrations = false } = {}) {
  const lines = ['- Secrets: `.env` files and anything that holds keys, tokens or passwords.'];
  if (migrations) lines.push('- A migration that is already merged: add a new one instead.');
  const gen = ['dist', 'build', 'vendor', 'generated', 'gen'].filter((d) => files.some((f) => f.startsWith(`${d}/`)));
  if (gen.length) lines.push(`- Generated or vendored folders: ${gen.map((d) => `\`${d}/\``).join(', ')}.`);
  lines.push(`- ${TO_FILL}: anything else Sureship and its agents must never change, such as production settings, billing or customer data. Delete this line when the list is complete.`);
  return { lines };
}

/** The six sections, drafted from the code. Returns { bodies, info }. */
export function draftFromCode(root) {
  const files = listProjectFiles(root);
  const stack = draftStack(root, files);
  const naming = draftNaming(root, files);
  const folders = draftFolders(files);
  const migrations = draftMigrations(files, stack);
  const brand = draftBrand(root, files);
  const offLimits = draftOffLimits(files, { migrations: migrations.found });
  return {
    bodies: {
      Stack: stack.lines.join('\n'),
      Naming: naming.lines.join('\n'),
      Folders: folders.lines.join('\n'),
      Migrations: migrations.lines.join('\n'),
      Brand: brand.lines.join('\n'),
      'Off-limits': offLimits.lines.join('\n'),
    },
    info: { files: files.length, languages: stack.languages, frameworks: stack.frameworks, data: stack.data, stacks: stack.stacks, naming: naming.styles, brand: brand.found },
  };
}
