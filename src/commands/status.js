// `sureship status`: every work item, its stage and what it waits on.
// With GitHub access it first brings each item's cache up to date from its pull request
// (head commit, signed verdict, merged), so a stale cache never misleads. Without access,
// or with --offline, it shows the local cache and says so.

import { gatherFacts } from '../github.js';
import { reconcile, saveItem, itemPr, short } from '../state.js';
import { listItems, describeItem, withSigners } from '../work.js';
import { resolveRepo } from '../github.js';
import { projectTree, hasCommit } from '../tree.js';
import { evaluate } from '../gate.js';
import { loadBaseConfig } from './check.js';

export async function statusRows({ root, config, gh = null }) {
  const rows = [];
  const baseConfigs = new Map(); // one read of the settings per base branch
  // a confirmed concept counts only with a signature from a reviewer key in the settings
  const signers = { keys: config?.reviewers?.keys, repo: gh?.repo || resolveRepo(process.env, root) || undefined };
  for (const { work, item, broken } of listItems(root, signers)) {
    if (broken) {
      rows.push({ id: broken.slug, title: null, path: null, owner: null, pr: null, sha: null, stage: 'unknown', waitsOn: 'its work.json to be fixed', note: broken.error });
      continue;
    }
    const pr = itemPr(item);
    const notes = [];
    let ctx = withSigners({ root }, signers);
    let facts = null;
    if (gh && pr) {
      try {
        facts = await gatherFacts(gh, config, pr);
        reconcile(item, { pr, headSha: facts.pr.headSha, merged: facts.pr.merged, verdict: facts.verdict }, ctx);
        if (facts.pr.state === 'closed' && !facts.pr.merged) notes.push('the pull request is closed without a merge');
        // stage files are judged as they are at the pull request's head, when this clone has it
        if (hasCommit(root, facts.pr.headSha)) ctx = withSigners({ tree: projectTree(root, facts.pr.headSha) }, signers);
        else if (work && item.path !== 'review-only') notes.push(`head commit ${short(facts.pr.headSha)} isn't in this clone, so files were read from the working tree`);
      } catch (e) {
        notes.push(`GitHub could not be read for #${pr}: ${e.message}`);
      }
    }
    saveItem(root, item);
    let stage = 'unknown';
    let waitsOn = '';
    try {
      const d = describeItem(item, work, ctx);
      stage = d.stage;
      waitsOn = d.waitsOn;
      if (d.note) notes.push(d.note);
      // reviewed, yet merge would still refuse (a sensitive path without a person's approval, a
      // failed gate): it waits on that first, as merge's own strict check says
      const merged = item.steps.merge?.status === 'done' && item.steps.merge.sha === item.sha;
      if (stage === 'merge' && facts && !merged) {
        const then = `, then \`sureship merge ${pr}\`${item.phasesLeft?.length ? `, then the program's next phase (${item.phasesLeft.length} left)` : ''}`;
        if (facts.pr.state !== 'open') waitsOn = 'the pull request to be reopened: it is closed without a merge';
        else {
          try {
            // merge reads the settings on the base branch and the facts with them, so status does too
            const ref = facts.pr.baseRef;
            if (!baseConfigs.has(ref)) baseConfigs.set(ref, await loadBaseConfig(gh, ref));
            const base = baseConfigs.get(ref);
            if (!base.config) waitsOn = base.error;
            else {
              const strictFacts = await gatherFacts(gh, base.config, pr, facts.pr);
              const held = evaluate(base.config, strictFacts, { strict: true });
              if (held.notGuarded) waitsOn = `nothing Sureship can merge: base branch ${ref} is not one Sureship guards (${base.config.baseBranches.join(', ')})`;
              else if (!held.ok) waitsOn = `${held.problems.join('; ')}${then}`;
            }
          } catch (e) {
            notes.push(`couldn't check what merge would say: ${e.message}`);
          }
        }
      }
    } catch (e) {
      waitsOn = 'a stage file Sureship can read';
      notes.push(e.message);
    }
    rows.push({
      id: item.id,
      title: work?.title || null,
      path: item.path,
      owner: work?.owner || null,
      pr,
      sha: item.sha,
      stage,
      waitsOn,
      note: notes.length ? notes.join('; ') : null,
    });
  }
  return rows;
}

export function renderStatus(rows, { checkedGitHub, reason } = {}) {
  const source = checkedGitHub ? 'checked against GitHub' : `local cache only${reason ? `: ${reason}` : ''}`;
  if (!rows.length) {
    return `sureship status: no work items yet (${source}).\nStart one with \`sureship work new <name>\`, or review a pull request with \`sureship review prepare <pr>\`.`;
  }
  const lines = [`sureship status: ${rows.length} work item${rows.length === 1 ? '' : 's'} (${source})`, ''];
  for (const r of rows) {
    const head = [r.id, r.title && r.title !== r.id ? `"${r.title}"` : null].filter(Boolean).join(' ');
    const facts = [r.path || 'path unknown', r.pr ? `#${r.pr}` : 'no pull request', r.sha ? short(r.sha) : null, r.owner ? `owner ${r.owner}` : null].filter(Boolean).join(', ');
    lines.push(`${head}  (${facts})`);
    lines.push(`  stage: ${r.stage}`);
    lines.push(`  waits on: ${r.waitsOn}`);
    if (r.note) lines.push(`  note: ${r.note}`);
  }
  return lines.join('\n');
}
