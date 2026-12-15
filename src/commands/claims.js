// `sureship claims check <name>`: does this work item's spec claim a migration number, port or
// feature flag that another spec already holds (refused), or a file that a spec on an open pull
// request also claims (a warning that names both owners)? `--post` also tells the other pull
// request.
//
// Two places hold claims: the specs on the base branch, which are taken for good once a number
// is there (a later phase of a program, or work already merged), and the specs that open pull
// requests change, read at their head. What comes from other branches is untrusted text: it is
// size-capped, and cleaned before it is printed.

import { readFileSync } from 'node:fs';
import { projectTree } from '../tree.js';
import { loadWork } from '../work.js';
import { tryGit, defaultBranch } from '../git.js';
import { claimsOfWork, specSlugsIn, compareClaims, plain, MAX_PHASES, MAX_SPEC_BYTES } from '../claims.js';

const MARK = (slug) => `<!-- sureship:claims:${slug} -->`;

/**
 * Returns { slug, ok, file, claims, clashes, shared, read (pull request numbers), base, notes,
 * problems, posted }. `gh` is the GitHub client, or null with `offline` saying why. `pr`, `head`
 * and `branch` say which pull request is this checkout's own; in GitHub Actions they come from
 * the run (`env`), since a pull request run checks out a merge commit.
 */
export async function runClaimsCheck(root, { slug, gh, offline = null, post = false, head, branch, pr: ownPr, env = process.env } = {}) {
  if (!loadWork(root, slug)) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  const run = actionsPull(env);
  ownPr ??= run.number;
  branch ??= run.headRef;
  head ??= tryGit(['rev-parse', '--verify', 'HEAD'], root);
  branch ??= tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  const tree = projectTree(root);
  const local = (rel) => {
    const b = tree.read(rel);
    return b == null ? null : b.toString('utf8');
  };
  const out = { slug, ok: false, file: null, claims: [], clashes: [], shared: [], read: [], base: null, notes: [], problems: [], posted: [] };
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
  const remote = (ref) => async (rel) => {
    const text = await gh.getFile(rel, ref);
    if (text != null && Buffer.byteLength(text, 'utf8') > MAX_SPEC_BYTES) throw new TooLarge(rel);
    return text;
  };
  // a spec too large to be valid (spec check refuses it too) is skipped with a note, so one
  // pull request can't block everyone's check; a GitHub error still refuses
  const read = async (ref, s, where) => {
    let c;
    try {
      c = await claimsOfWork(remote(ref), s, { maxPhases: MAX_PHASES });
    } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      out.notes.push(`${where} (${s}): ${e.message}, which spec check refuses too, so it wasn't compared`);
      return { claims: [], problems: [], skipped: true };
    }
    if (c?.problems.length) out.notes.push(`${where} (${s}): ${c.problems.length} claim line${c.problems.length === 1 ? '' : 's'} can't be read, so only the rest were compared`);
    return c;
  };

  // the base branch: numbers held by work that is merged or still to be built (later phases)
  const others = [];
  try {
    out.base = (await gh.repoInfo())?.default_branch || defaultBranch(root);
    const t = await gh.listTree(out.base);
    if (t.truncated) out.problems.push(`${out.base} has too many files for GitHub to list in one call, so some specs on it can't be read`);
    for (const s of specSlugsIn(t.paths).filter((x) => x !== slug)) {
      const c = await read(out.base, s, out.base);
      if (c && !c.skipped) others.push({ pr: null, where: out.base, slug: s, claims: c.claims });
    }
  } catch (e) {
    out.problems.push(`can't read the specs on ${out.base ?? 'the base branch'}: ${e.message}`);
  }

  // open pull requests: the specs each one changes, at its head
  const mine = [];
  const fromPrs = [];
  let prs = [];
  try {
    prs = await gh.listOpenPulls();
  } catch (e) {
    out.problems.push(`can't list the open pull requests: ${e.message}`);
  }
  for (const pr of prs) {
    try {
      const slugs = specSlugsIn(await gh.listFiles(pr.number));
      const ours = (ownPr != null && pr.number === ownPr) || (head && pr.headSha === head) || (branch && pr.headRef === branch);
      out.read.push(pr.number);
      if (ours && slugs.includes(slug)) mine.push(pr.number);
      for (const s of slugs.filter((x) => !(ours && x === slug))) {
        if (s === slug) out.notes.push(`#${pr.number} also has a work item named ${slug}: its claims are compared like anyone else's; one of you should rename`);
        const c = await read(pr.headSha, s, `#${pr.number}`);
        if (!c) {
          out.notes.push(`#${pr.number} (${s}): its spec can't be read at its head (deleted, or on a fork GitHub can't serve), so it wasn't compared`);
          continue;
        }
        if (c.skipped) continue;
        fromPrs.push({ pr: pr.number, where: `#${pr.number}`, title: plain(pr.title), author: pr.author ? plain(pr.author, 40) : null, url: pr.url ?? null, slug: s, claims: c.claims });
      }
    } catch (e) {
      out.problems.push(`#${pr.number}: can't read its specs: ${e.message}`);
    }
  }
  // a pull request that changes a spec on the base branch holds the newer claims
  const changed = new Set(fromPrs.map((o) => o.slug));
  const all = [...others.filter((o) => !changed.has(o.slug)), ...fromPrs];
  const cmp = compareClaims(own.claims, all);
  out.clashes = cmp.clashes;
  out.shared = cmp.shared;
  out.ok = !out.problems.length && !out.clashes.length;
  if (post && !out.problems.length) out.posted = await postWarnings(gh, slug, cmp, mine, out.read, out.notes, env);
  return out;
}

class TooLarge extends Error {
  constructor(rel) {
    super(`${rel} is larger than ${MAX_SPEC_BYTES / 1024} KB`);
  }
}

/** In a GitHub Actions pull request run: { number, headRef }; elsewhere, empty. */
export function actionsPull(env) {
  if (env.GITHUB_ACTIONS !== 'true') return {};
  const out = {};
  const m = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '');
  if (m) out.number = +m[1];
  if (env.GITHUB_HEAD_REF) out.headRef = env.GITHUB_HEAD_REF;
  if (out.number == null && env.GITHUB_EVENT_PATH) {
    try {
      const n = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))?.pull_request?.number;
      if (Number.isInteger(n)) out.number = n;
    } catch {
      // no event file: fall back to the checkout
    }
  }
  return out;
}

const label = (h) => (h.kind === 'file' ? `\`${h.value}\`` : `${h.kind} \`${h.value}\``);

/** One comment per other pull request, kept up to date (and marked resolved) rather than repeated. */
async function postWarnings(gh, slug, { clashes, shared }, mine, read, notes, env) {
  const byPr = new Map();
  for (const h of [...clashes, ...shared]) if (h.pr != null) byPr.set(h.pr, [...(byPr.get(h.pr) ?? []), h]);
  let me;
  try {
    me = (await gh.me())?.login;
  } catch {
    me = null;
  }
  if (!me && env.GITHUB_ACTIONS === 'true') me = 'github-actions[bot]'; // the Actions token can't read /user
  if (!me) {
    notes.push("nothing was posted: GitHub didn't say which account this token is, so its own comments can't be found");
    return [];
  }
  const where = mine.length ? `in ${mine.map((n) => `#${n}`).join(', ')}` : 'not in a pull request yet';
  const posted = [];
  for (const pr of read) {
    const hits = byPr.get(pr);
    try {
      const done = await postOne(gh, slug, pr, hits, me, where);
      if (done) posted.push(pr);
    } catch (e) {
      notes.push(`#${pr}: couldn't post the comment: ${e.message}`);
    }
  }
  return posted;
}

async function postOne(gh, slug, pr, hits, me, where) {
  const old = (await gh.listComments(pr)).find((c) => String(c.body ?? '').startsWith(MARK(slug)) && c.user?.login === me);
  if (!hits && !old) return false;
  let body;
  if (hits) {
    const lines = hits.map((h) =>
      h.kind === 'file'
        ? `- ${label(h)}: both change it. Two changes to one file can be fine; agree on an order.`
        : `- ${label(h)}: this pull request's \`${h.slug}\` holds it too. Only one can take it; the other picks a new one.`,
    );
    body = `${MARK(slug)}\n**Sureship clash check.** The work item \`${slug}\` (${where}) claims what this pull request's spec claims:\n\n${lines.join('\n')}\n\nRun \`sureship claims check <name>\` after either spec changes.`;
  } else {
    body = `${MARK(slug)}\n**Sureship clash check.** Resolved: the work item \`${slug}\` no longer claims anything this pull request's spec claims.`;
  }
  if (old?.body === body) return false;
  if (old) await gh.updateComment(old.id, body);
  else await gh.createComment(pr, body);
  return true;
}

export function renderClaimsCheck(r) {
  const who = (h) => (h.pr == null ? `${h.slug} on ${plain(h.where, 60)}` : `#${h.pr}${h.title ? ` "${plain(h.title)}"` : ''}${h.author ? ` (@${plain(h.author, 40)})` : ''} for ${h.slug}`);
  const lines = [];
  lines.push(`sureship claims check ${r.slug}: ${r.ok ? 'no clash' : 'REFUSED'}`);
  for (const p of r.problems) lines.push(`  - ${plain(p, 300)}`);
  for (const h of r.clashes) lines.push(`  - ${h.kind} ${h.value} is already claimed by ${who(h)}${h.theirs !== h.value ? ` (as ${plain(h.theirs, 60)})` : ''}: pick another, or agree that one of you gives it up`);
  if (r.shared.length) {
    lines.push('Shared files (a warning, not a refusal):');
    for (const h of r.shared) lines.push(`  - ${h.value} is also claimed by ${who(h)}: both owners should agree who changes it first`);
  }
  for (const n of r.notes) lines.push(`Note: ${plain(n, 300)}`);
  if (r.file) lines.push(`Compared ${r.claims.length} claim${r.claims.length === 1 ? '' : 's'} with ${r.base ? `the specs on ${r.base} and ` : ''}${r.read.length} open pull request${r.read.length === 1 ? '' : 's'}.`);
  if (r.posted.length) lines.push(`Told ${r.posted.map((n) => `#${n}`).join(', ')} in a comment.`);
  return lines.join('\n');
}
