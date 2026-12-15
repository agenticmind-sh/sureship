// `sureship status`: every work item, its stage and what it waits on.
// With GitHub access it first brings each item's cache up to date from its pull request
// (head commit, signed verdict, merged), so a stale cache never misleads. Without access,
// or with --offline, it shows the local cache and says so.

import { gatherFacts } from '../github.js';
import { reconcile, saveItem, itemPr, short } from '../state.js';
import { listItems, describeItem } from '../work.js';

export async function statusRows({ root, config, gh = null }) {
  const rows = [];
  for (const { work, item } of listItems(root)) {
    const pr = itemPr(item);
    let note = null;
    if (gh && pr) {
      try {
        const facts = await gatherFacts(gh, config, pr);
        reconcile(item, { pr, headSha: facts.pr.headSha, merged: facts.pr.merged, verdict: facts.verdict }, { root });
        if (facts.pr.state === 'closed' && !facts.pr.merged) note = 'the pull request is closed without a merge';
      } catch (e) {
        note = `GitHub could not be read for #${pr}: ${e.message}`;
      }
    }
    saveItem(root, item);
    const { stage, waitsOn } = describeItem(item, work, { root });
    rows.push({
      id: item.id,
      title: work?.title || null,
      path: item.path,
      owner: work?.owner || null,
      pr,
      sha: item.sha,
      stage,
      waitsOn,
      note,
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
    const facts = [r.path, r.pr ? `#${r.pr}` : 'no pull request', r.sha ? short(r.sha) : null, r.owner ? `owner ${r.owner}` : null].filter(Boolean).join(', ');
    lines.push(`${head}  (${facts})`);
    lines.push(`  stage: ${r.stage}`);
    lines.push(`  waits on: ${r.waitsOn}`);
    if (r.note) lines.push(`  note: ${r.note}`);
  }
  return lines.join('\n');
}
