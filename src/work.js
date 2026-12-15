// Work items. Each piece of work has a folder, `.sureship/work/<slug>/`, committed with the
// code so the team shares it. `work.json` there is the record of the item: its title, path,
// owner and pull request. Later stages add their files beside it (concept.md, spec.md).
// Its progress is cached locally in `.sureship/state/<slug>.json`, never committed.
//
// Pull requests reviewed without a work folder (the review-only path from 0.1) are items
// too, named `pr-<n>`, with only the local cache.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assertValid } from './schema.js';
import { PATHS, STAGE_INFO, newItem, loadItem, itemPr, nextStep, stepHolds, syncBuild, short } from './state.js';

export const WORK_DIR = '.sureship/work';
export const WORK_FILE = 'work.json';
export const SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{0,62}$';
const RESERVED = /^pr-\d+$/;

export const workSchema = {
  type: 'object',
  required: ['schema', 'slug', 'title', 'path', 'createdAt'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/work@1'] },
    slug: { type: 'string', pattern: SLUG_PATTERN },
    title: { type: 'string', minLength: 1 },
    path: { type: 'string', enum: Object.keys(PATHS) },
    owner: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'], min: 1 },
    createdAt: { type: 'string', minLength: 1 },
  },
};

export function assertSlug(slug) {
  const s = String(slug ?? '');
  if (!new RegExp(SLUG_PATTERN).test(s)) {
    throw new Error(`"${s}" is not a work item name: use lower-case letters, digits and dashes, such as date-format`);
  }
  if (RESERVED.test(s)) throw new Error(`"${s}" is kept for pull requests reviewed without a work folder: pick another name`);
  return s;
}

export function workDir(root, slug) {
  return join(root, WORK_DIR, assertSlug(slug));
}

/** The path, relative to the project, of a file in the item's work folder. */
export function workFile(slug, name) {
  return `${WORK_DIR}/${assertSlug(slug)}/${name}`;
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}

export function loadWork(root, slug) {
  const file = join(workDir(root, slug), WORK_FILE);
  if (!existsSync(file)) return null;
  let work;
  try {
    work = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
  assertValid(work, workSchema, file);
  if (work.slug !== slug) throw new Error(`${file} says its name is "${work.slug}", but its folder is "${slug}"`);
  return work;
}

/** Every work item with a folder, sorted by name. */
export function listWork(root) {
  const dir = join(root, WORK_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && new RegExp(SLUG_PATTERN).test(d.name) && existsSync(join(dir, d.name, WORK_FILE)))
    .map((d) => loadWork(root, d.name))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The work item that holds pull request `number`, if any. */
export function workForPr(root, number) {
  return listWork(root).find((w) => w.pr === number) || null;
}

export function createWork(root, { slug, title, path, owner = null, pr = null, now = new Date() }) {
  assertSlug(slug);
  if (!PATHS[path]) throw new Error(`unknown path "${path}"`);
  const file = join(workDir(root, slug), WORK_FILE);
  if (existsSync(file)) throw new Error(`work item "${slug}" already exists in ${WORK_DIR}/${slug}`);
  if (pr) assertPrFree(root, pr, slug);
  const work = {
    schema: 'sureship/work@1',
    slug,
    title: String(title || slug).trim() || slug,
    path,
    owner: owner || null,
    pr: pr || null,
    createdAt: now.toISOString(),
  };
  assertValid(work, workSchema, file);
  writeJson(file, work);
  return { work, file };
}

/** Link a work item to its pull request. A work item has one pull request. */
export function linkWork(root, slug, pr) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": make it with \`sureship work new ${slug}\``);
  if (work.pr === pr) return { work, changed: false };
  if (work.pr) throw new Error(`work item "${slug}" already belongs to pull request #${work.pr}`);
  assertPrFree(root, pr, slug);
  work.pr = pr;
  writeJson(join(workDir(root, slug), WORK_FILE), work);
  return { work, changed: true };
}

function assertPrFree(root, pr, slug) {
  const other = workForPr(root, pr);
  if (other && other.slug !== slug) throw new Error(`pull request #${pr} already belongs to work item "${other.slug}"`);
}

/** The cached progress for a work item, made fresh when there is none, kept in line with work.json. */
export function itemForWork(root, work) {
  const item = loadItem(root, work.slug) || newItem(work.slug, work.path, null, { pr: work.pr });
  item.path = work.path; // the committed record wins over the cache
  if (work.pr) item.pr = work.pr;
  return syncBuild(item, { root });
}

/** The item that tracks pull request `number`: its work item, or `pr-<n>` without one. */
export function itemForPr(root, number, path, headSha) {
  const work = workForPr(root, number);
  if (work) return { item: itemForWork(root, work), work };
  const id = `pr-${number}`;
  return { item: loadItem(root, id) || newItem(id, path, headSha, { pr: number }), work: null };
}

/** Every item: work folders first, then cached pull requests that have no work folder. */
export function listItems(root) {
  const works = listWork(root);
  const out = works.map((work) => ({ work, item: itemForWork(root, work) }));
  const taken = new Set(works.flatMap((w) => [w.slug, w.pr ? `pr-${w.pr}` : null]));
  const dir = join(root, '.sureship', 'state');
  if (existsSync(dir)) {
    const ids = readdirSync(dir)
      .map((f) => /^(pr-\d+)\.json$/.exec(f)?.[1])
      .filter((id) => id && !taken.has(id))
      .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
    for (const id of ids) out.push({ work: null, item: loadItem(root, id) });
  }
  return out;
}

/**
 * Where the item stands: { stage, waitsOn }. stage is the next stage to finish, or 'done'.
 * waitsOn says, in a line, what has to happen for that stage to be done.
 */
export function describeItem(item, work, ctx) {
  const stage = nextStep(item, ctx);
  if (!stage) return { stage: 'done', waitsOn: item.path.endsWith('qa') ? 'nothing: merged and in a QA checklist' : 'nothing: merged' };
  const pr = itemPr(item);
  const slug = work?.slug;
  const held = stepHolds(item, stage, ctx);
  const s = item.steps[stage];
  const info = STAGE_INFO[stage];
  const soon = info.arrives ? ` (arrives in ${info.arrives})` : '';
  let waitsOn;
  switch (stage) {
    case 'idea':
    case 'spec': {
      const file = slug ? workFile(slug, info.file) : info.file;
      waitsOn = s?.status === 'done' ? `${held.reason.replace(/^\w+ is not done: /, '')}: check it again` : `${file} to pass \`${info.check}\`${soon}`;
      break;
    }
    case 'build':
      waitsOn = slug ? `a pull request: link it with \`sureship work link ${slug} <pr>\`` : 'a pull request';
      break;
    case 'review':
      if (!pr) waitsOn = 'a pull request to review';
      else if (s?.status === 'failed' && s.sha === item.sha) waitsOn = `fixes: the review of ${short(item.sha)} asked for changes, then a new review`;
      else waitsOn = `a signed review of ${short(item.sha)}: \`sureship review prepare ${pr}\``;
      break;
    case 'merge':
      waitsOn = `\`sureship merge ${pr}\` on ${short(item.sha)}`;
      break;
    case 'qa':
      waitsOn = `a release QA checklist that includes #${pr}: \`${info.check}\`${soon}`;
      break;
    default:
      waitsOn = held.reason;
  }
  return { stage, waitsOn };
}
