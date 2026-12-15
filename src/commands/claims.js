// `sureship claims check <name>`: does this work item's spec claim a migration number, port or
// feature flag that a spec on an open pull request already holds (refused), or a file that one
// also claims (a warning that names both owners)? `--post` also tells the other pull request.

import { projectTree } from '../tree.js';
import { loadWork } from '../work.js';
import { claimsOfWork, specSlugsIn, compareClaims } from '../claims.js';

const MARK = (slug) => `<!-- sureship:claims:${slug} -->`;

/**
 * Returns { slug, ok, file, claims, clashes, shared, read (pull request numbers), notes,
 * problems, posted }. `gh` is the GitHub client, or null with `offline` saying why.
 */
export async function runClaimsCheck(root, { slug, gh, offline = null, post = false } = {}) {
  if (!loadWork(root, slug)) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  const tree = projectTree(root);
  const local = (rel) => {
    const b = tree.read(rel);
    return b == null ? null : b.toString('utf8');
  };
  const out = { slug, ok: false, file: null, claims: [], clashes: [], shared: [], read: [], notes: [], problems: [], posted: [] };
  let own;
  try {
    own = await claimsOfWork(local, slug);
  } catch (e) {
    out.problems.push(e.message);
    return out;
  }
  if (!own) {
    out.problems.push(`.sureship/work/${slug} has no spec.md or program.md: write the spec first (\`sureship spec new ${slug}\`)`);
    return out;
  }
  out.file = own.file;
  out.claims = own.claims;
  out.problems.push(...own.problems.map((x) => `${x} (run \`sureship spec check ${slug}\`)`));
  if (!gh) {
    out.problems.push(`can't read the open pull requests${offline ? ` (${offline})` : ''}, so nothing was compared: the clash check needs GitHub`);
    return out;
  }
  const others = [];
  const mine = [];
  for (const pr of await gh.listOpenPulls()) {
    const slugs = specSlugsIn(await gh.listFiles(pr.number));
    if (slugs.includes(slug)) mine.push(pr.number);
    out.read.push(pr.number);
    for (const s of slugs.filter((x) => x !== slug)) {
      const c = await claimsOfWork(async (rel) => gh.getFile(rel, pr.headSha), s);
      if (!c) continue;
      if (c.problems.length) out.notes.push(`#${pr.number} (${s}): ${c.problems.length} claim line${c.problems.length === 1 ? '' : 's'} can't be read, so only the rest were compared`);
      others.push({ pr: pr.number, title: pr.title ?? '', author: pr.author ?? null, url: pr.url ?? null, slug: s, claims: c.claims });
    }
  }
  const cmp = compareClaims(own.claims, others);
  out.clashes = cmp.clashes;
  out.shared = cmp.shared;
  out.ok = !out.problems.length && !out.clashes.length;
  if (post && (cmp.clashes.length || cmp.shared.length)) out.posted = await postWarnings(gh, slug, cmp, mine);
  return out;
}

const label = (h) => (h.kind === 'file' ? h.value : `${h.kind} ${h.value}`);

/** One comment per other pull request, kept up to date rather than repeated. */
async function postWarnings(gh, slug, { clashes, shared }, mine) {
  const byPr = new Map();
  for (const h of [...clashes, ...shared]) byPr.set(h.pr, [...(byPr.get(h.pr) ?? []), h]);
  const me = (await gh.me())?.login ?? null;
  const where = mine.length ? `in ${mine.map((n) => `#${n}`).join(', ')}` : 'not in a pull request yet';
  const posted = [];
  for (const [pr, hits] of byPr) {
    const lines = hits.map((h) =>
      h.kind === 'file'
        ? `- ${label(h)}: both change it. Two changes to one file can be fine; agree on an order.`
        : `- ${label(h)}: this pull request's \`${h.slug}\` holds it too. Only one can take it; the other picks a new one.`,
    );
    const body = `${MARK(slug)}\n**Sureship clash check.** The work item \`${slug}\` (${where}) claims what this pull request's spec claims:\n\n${lines.join('\n')}\n\nRun \`sureship claims check <name>\` after either spec changes.`;
    const old = (await gh.listComments(pr)).find((c) => String(c.body ?? '').startsWith(MARK(slug)) && (!me || c.user?.login === me));
    if (old) await gh.updateComment(old.id, body);
    else await gh.createComment(pr, body);
    posted.push(pr);
  }
  return posted;
}

export function renderClaimsCheck(r) {
  const who = (h) => `#${h.pr}${h.title ? ` "${h.title}"` : ''}${h.author ? ` (@${h.author})` : ''}`;
  const lines = [];
  const head = r.ok ? 'no clash' : 'REFUSED';
  lines.push(`sureship claims check ${r.slug}: ${head}`);
  for (const p of r.problems) lines.push(`  - ${p}`);
  for (const h of r.clashes) lines.push(`  - ${label(h)} is already claimed by ${who(h)} for ${h.slug}: pick another, or agree that one of you gives it up`);
  if (r.shared.length) {
    lines.push('Shared files (a warning, not a refusal):');
    for (const h of r.shared) lines.push(`  - ${h.value} is also claimed by ${who(h)} for ${h.slug}: both owners should agree who changes it first`);
  }
  for (const n of r.notes) lines.push(`Note: ${n}`);
  if (r.file) lines.push(`Compared ${r.claims.length} claim${r.claims.length === 1 ? '' : 's'} with ${r.read.length} open pull request${r.read.length === 1 ? '' : 's'}.`);
  if (r.posted.length) lines.push(`Told ${r.posted.map((n) => `#${n}`).join(', ')} in a comment.`);
  return lines.join('\n');
}
