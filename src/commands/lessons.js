// `sureship lessons match <paths>` lists the lessons that apply to the files a change touches.
// `sureship lessons index` rebuilds .sureship/lessons/index.md; `sureship lessons check` checks
// every lesson file. `sureship retro <pr>` turns the signed review findings on a pull request
// into lessons, and a mistake found on two pull requests into a draft rule for a person to
// accept with `sureship retro accept <topic>` or keep out with `sureship retro reject <topic>`.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  loadLessons,
  matchLessons,
  writeIndex,
  indexIsCurrent,
  appendLessons,
  areaFor,
  loadDrafts,
  saveDrafts,
  slugify,
  oneLine,
  plainFile,
  TOPIC_PATTERN,
  LESSONS_DIR,
  DRAFTS_FILE,
} from '../lessons.js';
import { findVerdicts, SEVERITIES } from '../verdict.js';
import { insideProject } from '../tree.js';
import { tryGit } from '../git.js';

export function runLessonsMatch(root, files) {
  const { lessons, errors } = loadLessons(root);
  return { matched: matchLessons(lessons, files), total: lessons.length, errors };
}

export function renderMatch({ matched, total, errors }, files) {
  const out = [];
  const n = matched.length;
  if (!total) out.push(`sureship lessons: no lessons yet in ${LESSONS_DIR}/`);
  else out.push(`sureship lessons: ${n} of ${total} lesson${total === 1 ? '' : 's'} apply to the ${files.length} file${files.length === 1 ? '' : 's'} given`);
  let area = null;
  for (const l of matched) {
    if (l.area !== area) {
      area = l.area;
      out.push('', `${l.area} (${l.file})`);
    }
    out.push(`  ${l.date} ${l.title}${l.from.length ? ` (from ${l.from.map((x) => `#${x}`).join(', ')})` : ''}`);
    out.push(`    rule: ${l.rule}`);
    out.push(`    matched: ${l.matched.join(', ')}`);
  }
  if (errors.length) out.push('', 'Lessons that could not be read, so they were not checked:', ...errors.map((e) => `  ${e}`));
  return out.join('\n');
}

export function runLessonsIndex(root) {
  const { areas, errors } = writeIndex(root);
  return { areas, errors, file: `${LESSONS_DIR}/index.md` };
}

/** Every lesson file, the draft rules and whether the index is current. */
export function runLessonsCheck(root) {
  const { areas, lessons, errors } = loadLessons(root);
  const drafts = loadDrafts(root);
  const problems = [...errors, ...drafts.errors];
  if (lessons.length && !indexIsCurrent(root, areas)) problems.push(`${LESSONS_DIR}/index.md is out of date: run \`sureship lessons index\``);
  return { areas, lessons: lessons.length, drafts: drafts.drafts, problems };
}

/** The topic a finding is about: its first tag, or its title when it has none. */
export function topicOf(finding) {
  const tag = (finding.tags || []).map((t) => slugify(t)).find(Boolean);
  return tag || slugify(finding.title) || 'finding';
}

const rank = (s) => SEVERITIES.indexOf(s);

/**
 * Turn the findings on one pull request into lessons, and repeats into draft rules.
 * Only verdicts signed with a reviewer key listed in the settings count. Running it
 * again on the same pull request adds nothing new.
 */
export async function runRetro({ root, config, gh, number, now = new Date() }) {
  const drafts = loadDrafts(root);
  if (drafts.errors.length) {
    throw new Error(`${LESSONS_DIR}/${DRAFTS_FILE} can't be read, and retro would overwrite it: ${drafts.errors.join('; ')}`);
  }
  const comments = await gh.listComments(number);
  const found = findVerdicts(comments, { repo: gh.repo, keys: config.reviewers.keys });
  const ignored = [...found.ignored];
  // a verdict is signed for one pull request: a copy pasted onto another one teaches nothing
  const verdicts = found.verdicts.filter(({ verdict, comment }) => {
    if (verdict.pr === number) return true;
    ignored.push(`verdict comment by ${comment.user?.login || 'unknown'} ignored: it is signed for #${verdict.pr}, not #${number}`);
    return false;
  });
  const before = loadLessons(root);
  if (before.errors.length) {
    throw new Error(`some lessons can't be read, and retro could add them again: fix them first (\`sureship lessons check\`): ${before.errors.join('; ')}`);
  }

  // one candidate per topic: the most severe finding on it, from any review round
  const byTopic = new Map();
  for (const { verdict } of verdicts) {
    for (const f of verdict.findings) {
      if (f.severity === 'nit') continue;
      if (!plainFile(f.file)) {
        ignored.push(`finding "${oneLine(f.title, 80)}" skipped: its file "${oneLine(f.file, 80)}" is not a plain path in the project`);
        continue;
      }
      const topic = topicOf(f);
      const had = byTopic.get(topic);
      if (!had || rank(f.severity) < rank(had.finding.severity)) byTopic.set(topic, { finding: f, verdict });
    }
  }

  const added = [];
  const already = [];
  for (const [topic, { finding, verdict }] of byTopic) {
    if (before.lessons.some((l) => l.topic === topic && l.from.includes(number))) {
      already.push(topic);
      continue;
    }
    const { area, paths } = areaFor(plainFile(finding.file), before.lessons);
    added.push({
      area,
      date: (verdict.createdAt || now.toISOString()).slice(0, 10),
      title: oneLine(finding.title, 120),
      paths,
      topic,
      from: [number],
      what: oneLine(finding.problem || finding.title),
      rule: oneLine(finding.fix || finding.title, 240),
      severity: finding.severity,
      file: plainFile(finding.file),
    });
  }
  if (added.length) appendLessons(root, added);

  // a topic found on two or more pull requests becomes a draft rule
  const after = added.length ? loadLessons(root) : before;
  const list = drafts.drafts.map((d) => ({ ...d }));
  const draftsAdded = [];
  const draftsSeen = [];
  for (const topic of byTopic.keys()) {
    const same = after.lessons.filter((l) => l.topic === topic);
    const prs = [...new Set(same.flatMap((l) => l.from))].sort((a, b) => a - b);
    if (prs.length < 2) continue;
    const had = list.find((d) => d.topic === topic);
    if (had) {
      const seen = [...new Set([...had.seenOn, ...prs])].sort((a, b) => a - b);
      if (seen.length !== had.seenOn.length) {
        had.seenOn = seen;
        draftsSeen.push(had);
      }
      continue;
    }
    const newest = [...same].sort((a, b) => b.date.localeCompare(a.date))[0];
    const d = { topic, status: 'draft', seenOn: prs, paths: [...new Set(same.flatMap((l) => l.paths))], rule: newest.rule, decided: null };
    list.push(d);
    draftsAdded.push(d);
  }
  if (draftsAdded.length || draftsSeen.length) saveDrafts(root, list);
  const index = writeIndex(root);
  return { verdicts: verdicts.length, ignored, added, already, draftsAdded, draftsSeen, errors: index.errors };
}

export function renderRetro(number, r) {
  const out = [];
  if (!r.verdicts) {
    out.push(`sureship retro: no signed review on #${number}, so there is nothing to learn from it yet.`);
  } else {
    out.push(`sureship retro: #${number} had ${r.verdicts} signed review${r.verdicts === 1 ? '' : 's'}.`);
    if (!r.added.length && !r.already.length) out.push('No findings above nit, so no new lessons.');
    for (const l of r.added) out.push(`  added to ${LESSONS_DIR}/${l.area}.md: ${l.title} (${l.severity}, topic ${l.topic})`);
    if (r.already.length) out.push(`  already learned from #${number}: ${r.already.join(', ')}`);
  }
  for (const d of r.draftsAdded) out.push(`  draft rule "${d.topic}": found on ${d.seenOn.map((n) => `#${n}`).join(', ')}. A person accepts it with \`sureship retro accept ${d.topic}\` or keeps it out with \`sureship retro reject ${d.topic}\`.`);
  for (const d of r.draftsSeen) out.push(`  draft rule "${d.topic}" (${d.status}) found again: now on ${d.seenOn.map((n) => `#${n}`).join(', ')}`);
  if (r.added.length) out.push('', 'Read the new lessons and make each rule a general one-line rule before committing them.');
  if (r.ignored.length) out.push('', ...r.ignored.map((i) => `  ${i}`));
  if (r.errors.length) out.push('', 'Lessons that could not be read:', ...r.errors.map((e) => `  ${e}`));
  return out.join('\n');
}

const RULES_HEADING = '## Rules from lessons';

/** Put a rule line at the end of the "Rules from lessons" section, adding the section if needed. */
export function addRule(text, line) {
  const lines = text.replace(/\s+$/, '').split('\n');
  const key = line.match(/\(topic [a-z0-9-]+,/)?.[0];
  if (lines.some((l) => l.trim() === line.trim() || (key && l.includes(key)))) return lines.join('\n') + '\n'; // already there
  const at = lines.findIndex((l) => l.trim() === RULES_HEADING);
  if (at === -1) {
    lines.push('', RULES_HEADING, '', 'Rules that review found broken on more than one pull request, accepted by a person.', '', line);
    return lines.join('\n') + '\n';
  }
  let end = lines.findIndex((l, i) => i > at && /^#{1,2} /.test(l));
  if (end === -1) end = lines.length;
  while (end > at + 1 && lines[end - 1].trim() === '') end -= 1;
  lines.splice(end, 0, line);
  return lines.join('\n') + '\n';
}

/** A person's decision on a draft rule. Accepting adds it to the project's review rules. */
export function runRetroDecide(root, config, { topic, decision, by, now = new Date() }) {
  if (!['accept', 'reject'].includes(decision)) throw new Error('use `sureship retro accept <topic>` or `sureship retro reject <topic>`');
  if (!topic || !TOPIC_PATTERN.test(topic)) throw new Error('name the draft rule by its topic, as drafts.md lists it');
  const { drafts, errors } = loadDrafts(root);
  if (errors.length) throw new Error(`${LESSONS_DIR}/${DRAFTS_FILE} can't be read: ${errors.join('; ')}`);
  const d = drafts.find((x) => x.topic === topic);
  if (!d) throw new Error(`no draft rule "${topic}" in ${LESSONS_DIR}/${DRAFTS_FILE}`);
  const status = decision === 'accept' ? 'accepted' : 'rejected';
  if (d.status === status) throw new Error(`draft rule "${topic}" is already ${status}`);
  if (d.status === 'accepted') throw new Error(`draft rule "${topic}" is already in the review rules: take it out of ${config.rules} by hand first`);
  const who = by || tryGit(['config', 'user.name'], root) || 'unknown';
  let rulesFile = null;
  if (status === 'accepted') {
    if (!insideProject(config.rules)) throw new Error(`the rules file "${config.rules}" is not inside the project`);
    rulesFile = config.rules;
    // the rule as it stands in the newest lesson on the topic, after a person tightened it
    const { lessons, errors: lessonErrors } = loadLessons(root);
    if (lessonErrors.length) throw new Error(`some lessons can't be read: fix them first (\`sureship lessons check\`): ${lessonErrors.join('; ')}`);
    const newest = lessons.filter((l) => l.topic === topic).sort((a, b) => b.date.localeCompare(a.date))[0];
    if (newest) d.rule = newest.rule;
    const path = join(root, config.rules);
    mkdirSync(dirname(path), { recursive: true });
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '# Review rules for this project\n';
    const scope = d.paths.length ? ` Applies to ${d.paths.join(', ')}.` : '';
    const line = `- ${oneLine(d.rule, 240)}${scope} (topic ${d.topic}, seen on ${d.seenOn.map((n) => `#${n}`).join(', ')})`;
    writeFileSync(path, addRule(text, line));
  }
  d.status = status;
  d.decided = `${now.toISOString().slice(0, 10)} by ${oneLine(who, 60)}`;
  saveDrafts(root, drafts);
  return { draft: d, rulesFile };
}
