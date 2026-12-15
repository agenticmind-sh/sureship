// The onboarding interview for a new project: a few questions, each with a recommended
// answer, that become the house rules and the first concept. The questions are data, so the
// terminal, the --answers file and the init skill (which asks them in chat) all ask the same
// ones. The size answer sets the track: Lite asks the fewest questions, Standard and
// Program ask more and fill the rest of the house rules from the answers.

import { assertValid } from './schema.js';
import { NO_BRAND, TRACKS } from './rules.js';

export const LITE_LIMIT = 10;

/** Conventions per language family, used as recommended answers. */
const CONVENTIONS = [
  {
    match: /typescript|javascript|node|next|react|vue|svelte|nuxt|express|deno|bun/i,
    naming: 'Files and folders in kebab-case (user-profile.ts); React components in PascalCase (UserCard.tsx); functions and variables in camelCase; types and classes in PascalCase; constants in UPPER_SNAKE_CASE.',
    folders: 'src/ for code, grouped by feature; test/ for tests; scripts/ for one-off tools; docs/ for documentation.',
  },
  {
    match: /python|django|flask|fastapi/i,
    naming: 'Modules, functions and variables in snake_case; classes in PascalCase; constants in UPPER_SNAKE_CASE (PEP 8).',
    folders: 'The package in src/<name>/; tests/ for tests; scripts/ for one-off tools; docs/ for documentation.',
  },
  {
    match: /\bgo\b|golang/i,
    naming: 'Package and folder names short and lower-case; file names in snake_case; exported names in PascalCase, the rest in camelCase (Go style).',
    folders: 'cmd/<app>/ for programs; internal/ for code only this project uses; pkg/ only for code others import.',
  },
  {
    match: /rust/i,
    naming: 'Files, modules, functions and variables in snake_case; types and traits in PascalCase; constants in UPPER_SNAKE_CASE.',
    folders: 'src/ for the crate; tests/ for integration tests; benches/ and examples/ as Cargo expects.',
  },
  {
    match: /ruby|rails/i,
    naming: 'Files, methods and variables in snake_case; classes and modules in PascalCase.',
    folders: 'The Rails layout: app/, config/, db/, lib/, spec/ or test/.',
  },
  {
    match: /java|kotlin|spring/i,
    naming: 'Classes in PascalCase, one per file named after it; methods and variables in camelCase; packages in lower case.',
    folders: 'The Gradle or Maven layout: src/main/ and src/test/.',
  },
];
const GENERIC = {
  naming: 'Files and folders in kebab-case; follow the language’s usual style for code names.',
  folders: 'src/ for code; test/ for tests; docs/ for documentation.',
};

export function conventionsFor(stack) {
  return CONVENTIONS.find((c) => c.match.test(String(stack || ''))) || GENERIC;
}

const isNone = (v) => /^\s*(none|no|n\/a|-|nothing)?\s*(yet)?\s*\.?\s*$/i.test(String(v ?? ''));

export function migrationsFor(database, stack = '') {
  if (isNone(database)) return 'None: the project has no database. Ask before adding one.';
  const both = `${database} ${stack}`;
  if (/prisma/i.test(both)) return 'Prisma Migrate: one migration per change in prisma/migrations/, made with `prisma migrate dev`. A merged migration is never edited; a new one fixes it.';
  if (/django/i.test(both)) return 'Django migrations, made with `makemigrations`, one per change. A merged migration is never edited; a new one fixes it.';
  if (/rails|ruby/i.test(both)) return 'Rails migrations in db/migrate/, one per change. A merged migration is never edited; a new one fixes it.';
  if (/sqlalchemy|alembic|python|fastapi|flask/i.test(both)) return 'Alembic revisions, one per change. A merged revision is never edited; a new one fixes it.';
  return 'One numbered SQL file per change in migrations/ (0001_create_users.sql). A merged migration is never edited; a new one fixes it.';
}

/**
 * The questions. `when` says on which tracks a question is asked; `recommend` is the
 * recommended answer (a function of earlier answers where it depends on them).
 */
export const QUESTIONS = Object.freeze([
  { key: 'building', ask: 'What are you building, in one sentence?', hint: 'What it does, such as "A booking page for a small dental clinic."', required: true },
  { key: 'users', ask: 'Who is it for?', hint: 'The people who will use it, such as "Patients booking from a phone, and the front desk."', required: true },
  { key: 'team', ask: 'Are you building it alone or with a team?', options: { solo: 'Alone', team: 'With a team' }, recommend: 'solo' },
  {
    key: 'size',
    ask: 'How big is it? This sets how many checks each piece of work goes through.',
    options: { side: 'A side project (Lite)', team: 'A team product (Standard)', large: 'A large system (Program)' },
    recommend: (a) => (a.team === 'team' ? 'team' : 'side'),
  },
  { key: 'stack', ask: 'Which languages and framework?', recommend: 'TypeScript on Node.js 22, with Next.js' },
  { key: 'database', ask: 'Which database? Say "none" if it has none.', recommend: 'PostgreSQL' },
  { key: 'deploy', ask: 'Where will it run?', recommend: 'One server with Docker' },
  { key: 'brand', ask: 'Does it have a brand yet? Name its colours, logo files and fonts, or say "none yet".', recommend: 'none yet' },
  { key: 'offLimits', ask: 'What must Sureship and its agents never touch?', recommend: 'Secrets and .env files, production data, and payment settings' },
  { key: 'naming', ask: 'How are files and code named?', when: ['team', 'large'], recommend: (a) => conventionsFor(a.stack).naming },
  { key: 'folders', ask: 'What goes in which folder?', when: ['team', 'large'], recommend: (a) => conventionsFor(a.stack).folders },
  { key: 'migrations', ask: 'How does the database schema change?', when: ['team', 'large'], recommend: (a) => migrationsFor(a.database, a.stack) },
  { key: 'requirements', ask: 'Which requirements must every change respect (uptime, security, privacy, accessibility, data location)?', when: ['large'], recommend: 'Written down in the first concept before any spec' },
]);

export const answersSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['building', 'users'],
  properties: {
    // one line each: an answer goes into the rule file and must not start a section of its own
    ...Object.fromEntries(QUESTIONS.map((q) => [q.key, q.options ? { type: 'string', enum: Object.keys(q.options) } : { type: 'string', minLength: 1, maxLength: 2000, pattern: '^[^\\r\\n]*$' }])),
    slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
  },
};

/** The questions asked on a track, given the answers so far. */
export function questionsFor(size) {
  return QUESTIONS.filter((q) => !q.when || q.when.includes(size));
}

export function recommended(q, answers) {
  return typeof q.recommend === 'function' ? q.recommend(answers) : q.recommend ?? null;
}

/** Match a typed answer to a choice: its key, its label, or the start of either. */
function pickOption(q, raw) {
  const v = String(raw).trim().toLowerCase();
  if (!v) return null;
  for (const [key, label] of Object.entries(q.options)) {
    if (key === v || label.toLowerCase() === v) return key;
  }
  const hits = Object.entries(q.options).filter(([key, label]) => key.startsWith(v) || label.toLowerCase().startsWith(v) || label.toLowerCase().includes(`(${v}`));
  return hits.length === 1 ? hits[0][0] : null;
}

/**
 * Run the interview. `given` holds answers already known (from --answers). `ask(q, recommended)`
 * asks a person and returns their text ('' takes the recommendation); without `ask`, a missing
 * answer takes its recommendation. Returns { answers, asked: [keys asked], track }.
 */
export async function runInterview({ given = {}, ask = null } = {}) {
  assertValid(given, ask ? { ...answersSchema, required: [] } : answersSchema, 'the answers');
  const answers = { ...given };
  const asked = [];
  for (let i = 0; i < QUESTIONS.length; i++) {
    const q = QUESTIONS[i];
    if (q.when && !q.when.includes(answers.size)) continue;
    if (answers[q.key] != null) continue;
    const rec = recommended(q, answers);
    if (!ask) {
      if (rec == null) throw new Error(`the answers have no "${q.key}" (${q.ask})`);
      answers[q.key] = rec;
      continue;
    }
    asked.push(q.key);
    for (let tries = 0; ; tries++) {
      const raw = String((await ask(q, rec)) ?? '').trim();
      let value = raw || rec;
      if (q.options && raw) value = pickOption(q, raw);
      if (value) {
        answers[q.key] = value;
        break;
      }
      if (tries >= 4) throw new Error(`no answer to "${q.ask}"`);
    }
  }
  return { answers, asked, track: TRACKS[answers.size] };
}

const STOP = new Set(['a', 'an', 'the', 'for', 'of', 'to', 'and', 'with', 'in', 'on', 'my', 'our', 'that', 'which', 'small', 'simple', 'new']);

/** A short name for the first piece of work, from what is being built. */
export function slugFrom(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/^(an?|the)\s+/, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w))
    .slice(0, 4);
  const s = words.join('-').replace(/-+/g, '-').slice(0, 40).replace(/-$/, '');
  return /^[a-z0-9]/.test(s) && !/^pr-\d+$/.test(s) ? s : 'first-idea';
}

const bullets = (text) =>
  String(text)
    .split(/\s*[;\n]\s*/)
    .map((s) => s.trim().replace(/^[-*]\s*/, ''))
    .filter(Boolean)
    .map((s) => `- ${s}`)
    .join('\n');

/** The six house-rule sections from the answers. */
export function houseRulesFromAnswers(a) {
  const conv = conventionsFor(a.stack);
  const stack = [
    `- Languages and framework: ${a.stack}`,
    `- Database: ${isNone(a.database) ? 'none' : a.database}`,
    `- Runs on: ${a.deploy}`,
    `- Team: ${a.team === 'team' ? 'a team' : 'one person'}`,
    `- Track: ${TRACKS[a.size]} (${a.size === 'side' ? 'side project' : a.size === 'team' ? 'team product' : 'large system'})`,
  ];
  if (a.requirements) stack.push(`- Requirements: ${a.requirements}`);
  return {
    Stack: stack.join('\n'),
    Naming: a.naming || conv.naming,
    Folders: a.folders || conv.folders,
    Migrations: a.migrations || migrationsFor(a.database, a.stack),
    Brand: isNone(a.brand) ? NO_BRAND : a.brand,
    'Off-limits': bullets(a.offLimits),
  };
}

/** The first concept for a new project, with the sections the idea stage fills in. */
export function firstConcept(a) {
  const title = String(a.building).replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return `---
status: exploring
---

# ${title}

## Problem

${title}. It is for: ${String(a.users).replace(/\s+/g, ' ').trim()}

## What exists

Nothing yet: this is a new project. The house rules are in .sureship/rules.md.

## Options

<!-- The ways this could be built, with what each costs. -->

## Decisions

<!-- What was chosen, by whom and why. -->

## Invariants

<!-- What must always stay true, each with the gate that proves it. -->

## Questions ledger

<!-- Open questions, each with its answer once there is one. -->

## Traps

<!-- What could go wrong and how it would show. -->

## Breakdown

<!-- The pieces of work, in order. -->

## Parked

<!-- Ideas kept for later. -->
`;
}
