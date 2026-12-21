#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { needsProxyRestart, RESTART_MARK } from './proxy.js';
import { parseArgs, prNumber } from './args.js';
import { loadConfig } from './config.js';
import { GitHub, resolveRepo, resolveToken } from './github.js';
import { repoRoot } from './git.js';
import { createInterface } from 'node:readline/promises';
import { runInit } from './commands/init.js';
import { runInterview, questionsFor, recommended, LITE_LIMIT } from './interview.js';
import { runRulesCheck, renderRulesCheck, runRulesConfirm, personAtTerminal, runRulesTemplate, ruleExamples, rulesFileOf } from './commands/rules.js';
import { runCheck } from './commands/check.js';
import { runMerge, Refused } from './commands/merge.js';
import { runGatesCommand } from './commands/gates.js';
import { prepareReview, submitReview } from './commands/review.js';
import { runKeysNew, runKeysShow } from './commands/keys.js';
import { statusRows, renderStatus } from './commands/status.js';
import { runWorkNew, runWorkLink } from './commands/work.js';
import { runConceptReady, renderConceptReady, runConceptConfirm } from './commands/concept.js';
import { runSpecNew, runSpecCheck, renderSpecCheck } from './commands/spec.js';
import { specReport, specSchema } from './spec.js';
import { assertValid } from './schema.js';
import { runDoctor, renderDoctor } from './commands/doctor.js';
import { runQa } from './commands/qa.js';
import { runClaimsCheck, renderClaimsCheck } from './commands/claims.js';
import { claimsSchema } from './claims.js';
import { runBuildStart, runFixStart, runBuildStop, runBuildOpen, renderBuild, renderStop } from './commands/build.js';
import { buildResultSchema, buildStopSchema } from './build.js';
import { driftSchema } from './drift.js';
import { runDrift, renderDrift } from './commands/drift.js';
import { verifyDeploy, renderVerify } from './commands/verify-deploy.js';
import { runLessonsMatch, renderMatch, runLessonsIndex, runLessonsCheck, runRetro, renderRetro, runRetroDecide } from './commands/lessons.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `sureship ${VERSION}: ship only what's proven

Usage:
  sureship init [--mode enforce|warn|off] [--base <branch>] [--action-ref <ref>] [--dry-run] [--force]
      Set up this repo: settings, the rule file and the GitHub workflow. --action-ref pins the
      workflow to another tag or commit of Sureship (the default is v0.1).
  sureship init --new [--answers <file.json>] [--slug <name>] [--dry-run]
      A new project: ask up to ten questions (more for a team product or a large system),
      write the house rules from the answers and the first concept. --answers reads them
      from a file instead; \`init --new --questions\` prints the questions as JSON.
  sureship init --from-code [--dry-run]
      A project with code: draft the house rules (stack, naming, folders, migrations, brand,
      off-limits) from what is there, for a person to read and confirm.
  sureship rules check [--json]
      Exits 0 only when every house-rule section is filled in and a person confirmed them.
  sureship rules confirm [--by <name>]
      Confirm the house rules as they are now. Asks at a terminal; never from a script.
  sureship rules template [--example <name> | --list] [--out <file>]
      Print the template for a project's rule file, with what goes in each section, or a
      filled-in example (--list names them). --out writes it to a new file in the project.
  sureship concept ready <name> [--json]
      Exits 0 only when the work item's concept has every section, no open question and a
      gate for every invariant. Records \`status: ready\` when it passes.
  sureship concept confirm <name> [--by <name>]
      A person confirms the concept: who, the commit and a digest of the file, signed with
      the reviewer key. Asks at a terminal; never from a script. Passes the idea stage.
  sureship spec new <name> [--program]
      Start the work item's spec.md (or program.md with phases/ for work bigger than one
      pull request), anchored at the current commit. Needs a confirmed concept.
  sureship spec check <name> [--json]
      Exits 0 only when the spec has every section, its four code checks, a path and a gate
      for every task, a gate for every concept invariant, and paths that match the code at
      its anchor commit. Passes the spec stage.
  sureship claims check <name> [--pr <n>] [--post] [--json]
      Compares the spec's claims with the specs on the base branch and on every open pull
      request. Exits 1 when a migration number, port or feature flag is already claimed; a
      file shared with an open pull request is a warning that names both owners. --pr names
      this work item's own pull request (found from the branch, or the Actions run, by
      default). --post also tells the other pull request in a comment.
  sureship build start <name> [--base <branch>] [--json]
      Checks the spec and the clash check again, then makes branch sureship/<name> in its own
      worktree (.sureship/worktrees/<name>, or the settings' "worktrees") and records that the
      build started. Refuses without a passed spec check and clash check.
  sureship build stop <name> --file <f> --symbol <s> --expected <e> --actual <a> [--task <n>] [--json]
      The code contradicts the spec: record it. The build can't open its pull request until
      the spec is fixed and passes again.
  sureship build open <name> [--title <t>] [--summary <text>] [--draft] [--json]
      In the build's worktree: check again, push the branch and open the pull request, its
      body carrying the spec's verification table, then link the work item to it.
  sureship fix start <name> [--title <t>] [--base <branch>] [--json]
  sureship fix open <name> [--title <t>] [--summary <text>] [--draft] [--json]
      A small change with no spec (review-only path), in its own branch and worktree. Refused
      past 10 files or 400 changed lines: bigger work gets a spec.
  sureship program next <name> [--json]
      In the main checkout: read the program's phases and their pull requests from GitHub,
      and say the one step that comes next (build, open, review, fix, merge, pull) or what a
      person must do (a phase past its review rounds, an exit gate to sign off). Exits 0 when
      the program can go on, 2 when it waits on a person, 1 when it is refused.
  sureship program build <name> [--base <branch>] [--json]
      Start the program's next phase: branch sureship/<name>/<phase> in its own worktree,
      once the phase before it is merged and pulled. Then build it and \`sureship build open\`.
  sureship polish start <name> --screen <screen>[=<where>]... [--title <t>] [--base <branch>] [--json]
  sureship polish screens <name> --screen <screen>[=<where>]... [--json]
  sureship polish shot <name> <screen> --before|--after <image> [--at <commit>] [--json]
  sureship polish check <name> [--json]
      Screen work: start makes a fix that names the screens it changes (screens names them for
      a fix or build that has started). Each screen gets a before shot of the code as the base
      has it and an after shot of the committed change, recorded in the work folder. check,
      which \`fix open\` and \`build open\` run too, passes when every screen has both shots and
      the colours and fonts the change adds are in the Brand section of the house rules.
  sureship investigate start <name> --title <the symptom>
  sureship investigate check <name> [--json]
  sureship investigate done <name> [--json]
  sureship investigate hand <name> [--to fix|spec] [--name <work>] [--base <branch>] [--json]
      Find a bug's root cause from evidence, in .sureship/investigations/<name>.md. done passes
      only when one hypothesis is confirmed by evidence, none is open, every request for
      evidence is answered or skipped, and the root cause names evidence and a place in the
      code. hand then starts the fix, or a work item whose concept starts from the cause.
  sureship review prepare <pr>
      Gather what a fresh reviewer needs into .sureship/state/pr-<n>.context.json.
  sureship gates [--pr <n> | --base <ref>] [--only a,b]
      Run the gates this change needs on the current commit and record the evidence. Without
      --pr it compares with --base, or with origin/<the first guarded branch>.
  sureship review submit <pr> --verdict <file.json> [--security <result.json> | --security-none <why>]
      Check the verdict, attach the evidence, sign it and post the review on the pull request.
      --security is the result of Cloudflare's security-audit skill (its gate's --json file).
  sureship audit <final.json> [--version <v>] [--baseline <baseline.json>] [--force] [--json]
      Before a release: record a summary of a full audit with Cloudflare's skill in
      .sureship/releases/<version>/audit.json, beside the QA checklist.
  sureship keys new [--name <name>] [--out <file>] [--force]
      Make the reviewer signing key and add its public key to .sureship/config.json.
  sureship keys show
      Print the public key of the signing key in use.
  sureship drift <pr> [--json]
      For a pull request built from a spec: every changed file a task names, and every path
      the spec names still there. Each miss is a finding.
  sureship check <pr> [--post]
      Work out the ${'sureship/verdict'} result. --post publishes it as a commit status.
  sureship merge <pr> [--dry-run] [--wait-checks <minutes>]
      Merge only if every rule holds on the reviewed commit. Refuses otherwise.
  sureship doctor [--offline] [--json]
      Check the settings, the reviewer key, the workflow and that the check is required.
  sureship qa --since <tag> [--version <v>] [--to <ref>] [--offline] [--dry-run] [--force] [--json]
      Write .sureship/releases/<version>/qa.md: each pull request merged since the tag, with
      what to test and how, grouped by area. Steps in suggested.json beside it fill the gaps.
  sureship verify-deploy [<sha>] --branch <name> [--json]
      For a deploy pipeline: exits 0 only when the commit is on a guarded branch and a pull
      request merged it there through a signed review. Exits 1 with the reason otherwise.
      In GitHub Actions the SHA and branch default to the run's. SURESHIP_DEPLOY_KEYS pins
      the reviewer keys the deploy trusts. Needs no checkout.
  sureship work new <name> [--title <text>] [--pr <n>] [--owner <name>] [--path review-only|full]
      Start a work item in .sureship/work/<name>/, committed with the code. On the full
      path it starts with a concept to fill in.
  sureship work link <name> <pr>
      Tie a work item to its pull request.
  sureship status [--offline] [--json]
      Every work item, its stage and what it waits on, checked against GitHub when it can.
  sureship lessons match <path>... [--json]
      The lessons in .sureship/lessons/ that apply to these files.
  sureship lessons index | lessons check
      Rebuild the lessons index, or check every lesson file and the draft rules.
  sureship retro <pr>
      Turn the signed review findings on a pull request into lessons. A mistake found on
      two pull requests becomes a draft rule in .sureship/lessons/drafts.md.
  sureship retro accept <topic> [--by <name>] | retro reject <topic> [--by <name>]
      A person's decision on a draft rule. Accepting adds it to the review rules.

GitHub access uses GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`, through the REST API.
Verdicts are signed with SURESHIP_SIGNING_KEY, SURESHIP_SIGNING_KEY_FILE or
~/.config/sureship/signing-key.pem. Only signed verdicts count.
`;

/** The onboarding interview at a terminal. Enter takes the recommended answer. */
async function interview() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('A few questions about the project. Press Enter to take the recommended answer.\n');
    let n = 0;
    return await runInterview({
      ask: async (q, rec) => {
        n += 1;
        const lines = [`${n}. ${q.ask}`];
        if (q.hint) lines.push(`   ${q.hint}`);
        if (q.options) lines.push(...Object.entries(q.options).map(([k, label]) => `   ${k}: ${label}${k === rec ? ' (recommended)' : ''}`));
        else if (rec) lines.push(`   Recommended: ${rec}`);
        console.log(lines.join('\n'));
        return rl.question('> ');
      },
    });
  } finally {
    rl.close();
  }
}

function github(root) {
  const repo = resolveRepo(process.env, root);
  if (!repo) throw new Error('cannot tell which GitHub repo this is: set GITHUB_REPOSITORY=owner/name or add an origin remote');
  const token = resolveToken();
  if (!token) throw new Error('no GitHub token: set GITHUB_TOKEN or sign in with `gh auth login`');
  return new GitHub({ token, repo, apiUrl: process.env.GITHUB_API_URL || undefined });
}

async function main(argv) {
  const args = parseArgs(argv, { boolean: ['dryRun', 'force', 'post', 'help', 'offline', 'json', 'new', 'fromCode', 'questions', 'program', 'draft', 'before', 'after', 'list'], multi: ['screen'] });
  const [cmd, ...rest] = args._;
  if (args.version && cmd !== 'qa' && cmd !== 'audit') return console.log(VERSION); // qa and audit take --version <v> for the release
  if (!cmd || args.help || cmd === 'help') return console.log(HELP);
  if (cmd === 'keys') {
    const [sub] = rest;
    if (sub === 'new') {
      let root = null;
      try {
        root = repoRoot();
      } catch {
        root = null; // outside a repo: just make the key and print the public half
      }
      runKeysNew(root, { out: typeof args.out === 'string' ? args.out : undefined, name: typeof args.name === 'string' ? args.name : undefined, force: Boolean(args.force) });
      return 0;
    }
    if (sub === 'show') {
      runKeysShow();
      return 0;
    }
    throw new Error('use `sureship keys new` or `sureship keys show`');
  }
  if (cmd === 'verify-deploy') {
    // runs in a deploy pipeline, which may have no checkout
    let root = process.cwd();
    try {
      root = repoRoot();
    } catch {
      // not in a repo: GITHUB_REPOSITORY says which one
    }
    const env = process.env;
    const ref = rest[0] ?? env.GITHUB_SHA;
    if (rest.length > 1) throw new Error('give one commit');
    const branch = args.branch !== undefined ? args.branch : env.GITHUB_REF_TYPE === 'branch' ? env.GITHUB_REF_NAME : undefined;
    const pinnedKeys = (env.SURESHIP_DEPLOY_KEYS || '').split(/[\s,]+/).filter(Boolean);
    let r;
    try {
      r = await verifyDeploy(github(root), ref, { branch, pinnedKeys });
    } catch (e) {
      // fail closed: anything that stops the check stops the deploy
      r = { ok: false, sha: null, checks: [], notes: [], reasons: [`could not check: ${e.message}`] };
    }
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else (r.ok ? console.log : console.error)(renderVerify(r));
    return r.ok ? 0 : 1;
  }
  const root = repoRoot();

  switch (cmd) {
    case 'init': {
      const str = (v, name) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'string') throw new Error(`--${name} needs a value`);
        return v;
      };
      let answers = null;
      if (args.new) {
        const file = str(args.answers, 'answers');
        const given = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
        if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error(`${file} must hold a JSON object of answers (see \`sureship init --new --questions\`)`);
        if (args.questions) {
          const size = typeof given.size === 'string' ? given.size : 'side';
          const qs = questionsFor(size).map((q) => ({ key: q.key, ask: q.ask, hint: q.hint, options: q.options, recommended: recommended(q, given), required: Boolean(q.required) }));
          console.log(JSON.stringify({ track: size, limit: size === 'side' ? LITE_LIMIT : null, questions: qs }, null, 2));
          return 0;
        }
        if (file) answers = (await runInterview({ given })).answers;
        else if (personAtTerminal()) answers = (await interview()).answers;
        else throw new Error('init --new asks questions: run it in a terminal, or pass --answers <file.json> (see `sureship init --new --questions`)');
      } else if (args.answers !== undefined || args.questions) {
        throw new Error('--answers and --questions go with --new');
      }
      runInit(root, { mode: args.mode, base: args.base, dryRun: Boolean(args.dryRun), force: Boolean(args.force), answers, fromCode: Boolean(args.fromCode), slug: str(args.slug, 'slug'), actionRef: str(args.actionRef, 'action-ref') });
      return 0;
    }
    case 'rules': {
      const [sub] = rest;
      if (sub === 'check') {
        const r = runRulesCheck(root);
        if (args.json) console.log(JSON.stringify({ file: r.file, ok: r.ok, filled: r.filled, confirmed: r.confirmed, confirmation: r.parsed?.confirmation ?? null, problems: r.problems, notes: r.notes }, null, 2));
        else (r.ok ? console.log : console.error)(renderRulesCheck(r));
        return r.ok ? 0 : 1;
      }
      if (sub === 'confirm') {
        const interactive = personAtTerminal();
        const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
        try {
          await runRulesConfirm(root, { by: typeof args.by === 'string' ? args.by : undefined, interactive, ask: rl ? (p) => rl.question(p) : null });
        } finally {
          rl?.close();
        }
        return 0;
      }
      if (sub === 'template') {
        if (args.list && (args.example !== undefined || args.out !== undefined)) throw new Error('--list goes alone: run `sureship rules template --list`, then `--example <name>`');
        if (args.list) {
          const names = ruleExamples();
          console.log(names.length ? names.join('\n') : 'sureship rules: no examples ship with this version');
          return 0;
        }
        const value = (name) => {
          if (args[name] === undefined) return null;
          if (typeof args[name] !== 'string') throw new Error(`--${name} needs a value`);
          return args[name];
        };
        let reads = null;
        try {
          reads = rulesFileOf(root);
        } catch {
          reads = null; // a broken config is for `sureship doctor`; the template still writes
        }
        const r = runRulesTemplate(root, { example: value('example'), out: value('out') });
        if (r.wrote) {
          const lines = [`sureship rules: wrote ${r.source} to ${r.wrote} (from the project's root).`];
          lines.push(r.source.startsWith('examples/') ? 'It is an example: rewrite every section for this project before anyone confirms it.' : 'Fill in every section marked (to fill in), then a person runs `sureship rules confirm`.');
          if (r.wrote !== reads) lines.push(`${reads ? `Sureship reads ${reads}: to` : 'To'} use this file, set "rules": "${r.wrote}" in .sureship/config.json.`);
          console.log(lines.join('\n'));
        }
        else process.stdout.write(r.text);
        return 0;
      }
      throw new Error('use `sureship rules check`, `sureship rules confirm` or `sureship rules template`');
    }
    case 'concept': {
      const [sub, slug] = rest;
      if (sub === 'ready') {
        const r = runConceptReady(root, { slug, log: null });
        if (args.json) console.log(JSON.stringify({ file: r.file, ok: r.ok, status: r.verified === false ? 'unverified' : r.status, confirmed: r.verified === true, verified: r.verified ?? null, changed: r.changed, problems: r.problems, notes: r.notes }, null, 2));
        else (r.ok ? console.log : console.error)(renderConceptReady(r));
        return r.ok ? 0 : 1;
      }
      if (sub === 'confirm') {
        const interactive = personAtTerminal();
        const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
        try {
          await runConceptConfirm(root, { slug, by: typeof args.by === 'string' ? args.by : undefined, interactive, ask: rl ? (p) => rl.question(p) : null });
        } finally {
          rl?.close();
        }
        return 0;
      }
      throw new Error('use `sureship concept ready <name>` or `sureship concept confirm <name>`');
    }
    case 'build':
    case 'fix': {
      const [sub, slug] = rest;
      const str = (v) => (typeof v === 'string' ? v : undefined);
      const config = loadConfig(root);
      const connect = () => {
        try {
          return { gh: github(root), offline: null };
        } catch (e) {
          return { gh: null, offline: e.message };
        }
      };
      const done = (r, verb) => {
        if (args.json) console.log(JSON.stringify(assertValid(r, buildResultSchema, `${cmd} ${verb}`), null, 2));
        else (r.ok ? console.log : console.error)(renderBuild(r, verb));
        return r.ok ? 0 : 1;
      };
      if (sub === 'start') {
        const r = cmd === 'build'
          ? await runBuildStart(root, { slug, ...connect(), config, base: str(args.base) })
          : await runFixStart(root, { slug, title: str(args.title), config, base: str(args.base) });
        return done(r, 'start');
      }
      if (sub === 'open') {
        const r = await runBuildOpen(root, { slug, ...connect(), config, title: str(args.title), summary: str(args.summary) ?? '', draft: Boolean(args.draft) });
        if (r.ok && r.kind !== cmd) r.notes.push(`"${slug}" is a ${r.kind}; \`sureship ${r.kind} open\` does the same`);
        return done(r, 'open');
      }
      if (sub === 'stop' && cmd === 'build') {
        const r = runBuildStop(root, { slug, file: str(args.file), symbol: str(args.symbol), expected: str(args.expected), actual: str(args.actual), task: args.task ?? null });
        if (args.json) console.log(JSON.stringify(assertValid(r, buildStopSchema, 'build stop'), null, 2));
        else console.error(renderStop(r, slug));
        return 1;
      }
      throw new Error(cmd === 'build' ? 'use `sureship build start|stop|open <name>`' : 'use `sureship fix start|open <name>`');
    }
    case 'spec': {
      const [sub, slug] = rest;
      if (sub === 'new') {
        runSpecNew(root, { slug, program: Boolean(args.program) });
        return 0;
      }
      if (sub === 'check') {
        const r = runSpecCheck(root, { slug });
        if (args.json) console.log(JSON.stringify(assertValid(specReport(r), specSchema, 'spec check'), null, 2));
        else (r.ok ? console.log : console.error)(renderSpecCheck(r));
        return r.ok ? 0 : 1;
      }
      throw new Error('use `sureship spec new <name>` or `sureship spec check <name>`');
    }
    case 'claims': {
      const [sub, slug] = rest;
      if (sub !== 'check') throw new Error('use `sureship claims check <name>`');
      let gh = null;
      let offline = null;
      try {
        gh = github(root);
      } catch (e) {
        offline = e.message;
      }
      const pr = args.pr == null ? undefined : prNumber(args.pr);
      const r = await runClaimsCheck(root, { slug, gh, offline, post: Boolean(args.post), pr });
      if (args.json) console.log(JSON.stringify(assertValid(r, claimsSchema, 'claims check'), null, 2));
      else (r.ok ? console.log : console.error)(renderClaimsCheck(r));
      return r.ok ? 0 : 1;
    }
    case 'drift': {
      const number = prNumber(rest[0]);
      const r = await runDrift(github(root), number);
      if (args.json) console.log(JSON.stringify(assertValid(r, driftSchema, 'drift'), null, 2));
      else ((r.findings.length || r.problems.length) ? console.error : console.log)(renderDrift(r));
      return r.findings.length || r.problems.length ? 1 : 0;
    }
    case 'check': {
      const gh = github(root);
      const { result, markdown, posted } = await runCheck(gh, prNumber(rest[0]), { post: Boolean(args.post) });
      if (!result) return 0;
      console.log(markdown);
      if (posted) console.log(`\nPosted ${result.state} to the pull request's head commit.`);
      return result.state === 'success' ? 0 : 1;
    }
    case 'merge': {
      const gh = github(root);
      try {
        await runMerge(gh, prNumber(rest[0]), { dryRun: Boolean(args.dryRun), waitChecks: Number(args.waitChecks || 0) });
        return 0;
      } catch (e) {
        if (e instanceof Refused) {
          console.error(`sureship merge: REFUSED: ${e.message}`);
          return 2;
        }
        throw e;
      }
    }
    case 'gates': {
      const config = loadConfig(root);
      if (args.base !== undefined && typeof args.base !== 'string') throw new Error('--base needs a value: a branch or commit to compare with');
      if (args.pr !== undefined && args.base !== undefined) throw new Error('use --pr or --base, not both: with --pr the files come from the pull request');
      const number = args.pr ? prNumber(args.pr) : null;
      const gh = number ? github(root) : null;
      const only = typeof args.only === 'string' ? args.only.split(',') : undefined;
      const { failed, file } = await runGatesCommand({ root, config, gh, number, base: args.base, only });
      console.log(`evidence: ${file}`);
      if (failed.length) {
        console.error(`required gate(s) did not pass: ${failed.map((f) => f.gate).join(', ')}`);
        return 1;
      }
      return 0;
    }
    case 'review': {
      const [sub, n] = rest;
      const config = loadConfig(root);
      const gh = github(root);
      if (sub === 'prepare') {
        await prepareReview({ root, config, gh, number: prNumber(n) });
        return 0;
      }
      if (sub === 'submit') {
        if (!args.verdict || args.verdict === true) throw new Error('--verdict <file.json> is required');
        if (args.security === true) throw new Error('--security needs the file the skill\'s gate wrote (gate.cjs --json)');
        if (args.securityNone === true) throw new Error('--security-none needs a reason, such as "only docs changed"');
        await submitReview({ root, config, gh, number: prNumber(n), verdictFile: args.verdict, securityFile: args.security, securityNone: args.securityNone });
        return 0;
      }
      throw new Error('use `sureship review prepare <pr>` or `sureship review submit <pr> --verdict <file>`');
    }
    case 'work': {
      const [sub, slug, n] = rest;
      const str = (v) => (typeof v === 'string' ? v : undefined);
      if (sub === 'new') {
        runWorkNew(root, loadConfig(root), { slug, title: str(args.title), path: str(args.path), owner: str(args.owner), pr: args.pr ? prNumber(args.pr) : null });
        return 0;
      }
      if (sub === 'link') {
        runWorkLink(root, { slug, pr: prNumber(n ?? args.pr) });
        return 0;
      }
      throw new Error('use `sureship work new <name>` or `sureship work link <name> <pr>`');
    }
    case 'status': {
      const config = loadConfig(root);
      let gh = null;
      let reason = args.offline ? 'asked for --offline' : null;
      if (!args.offline) {
        try {
          gh = github(root);
        } catch (e) {
          reason = e.message;
        }
      }
      const rows = await statusRows({ root, config, gh });
      if (args.json) console.log(JSON.stringify({ checkedGitHub: Boolean(gh), items: rows }, null, 2));
      else console.log(renderStatus(rows, { checkedGitHub: Boolean(gh), reason }));
      return 0;
    }
    case 'doctor': {
      let gh = null;
      let ghError = args.offline ? 'asked for --offline' : null;
      if (!args.offline) {
        try {
          gh = github(root);
        } catch (e) {
          ghError = e.message;
        }
      }
      const results = await runDoctor({ root, gh, ghError });
      if (args.json) console.log(JSON.stringify({ results }, null, 2));
      else console.log(renderDoctor(results));
      if (results.some((r) => r.status === 'fail')) return 1;
      // nothing wrong was found, but the required check was not verified: say so in the exit code too
      return !args.offline && results.some((r) => r.unverified) ? 2 : 0;
    }
    case 'program': {
      const [sub, slug] = rest;
      const prog = await import('./commands/program.js');
      const config = loadConfig(root);
      let gh = null;
      let offline = null;
      try {
        gh = github(root);
      } catch (e) {
        offline = e.message;
      }
      if (sub === 'next') {
        const r = await prog.runProgramNext(root, { slug, gh, offline, config });
        if (args.json) console.log(JSON.stringify(assertValid(r, prog.programNextSchema, 'program next'), null, 2));
        else (r.action === 'refused' ? console.error : console.log)(prog.renderProgramNext(r));
        return r.action === 'refused' ? 1 : r.person ? 2 : 0;
      }
      if (sub === 'build') {
        const r = await prog.runProgramBuild(root, { slug, gh, offline, config, base: typeof args.base === 'string' ? args.base : undefined });
        if (args.json) console.log(JSON.stringify(assertValid(r, buildResultSchema, 'program build'), null, 2));
        else (r.ok ? console.log : console.error)(renderBuild(r, 'start'));
        return r.ok ? 0 : 1;
      }
      throw new Error('use `sureship program next|build <name>`');
    }
    case 'polish': {
      const [sub, slug, screen] = rest;
      const pol = await import('./commands/polish.js');
      const { polishCheckSchema, polishShotSchema, polishScreensSchema } = await import('./polish.js');
      const str = (v) => (typeof v === 'string' ? v : undefined);
      const show = (r, schema, verb, ok = true) => {
        if (args.json) console.log(JSON.stringify(assertValid(r, schema, `polish ${verb}`), null, 2));
        else (ok ? console.log : console.error)(pol.renderPolish(r, verb));
        return ok ? 0 : 1;
      };
      if (sub === 'start') {
        const r = await pol.runPolishStart(root, { slug, title: str(args.title), screens: args.screen, config: loadConfig(root), base: str(args.base) });
        return show(r, buildResultSchema, 'start', r.ok);
      }
      if (sub === 'screens') return show(pol.runPolishScreens(root, { slug, screens: args.screen }), polishScreensSchema, 'screens');
      if (sub === 'shot') {
        if (Boolean(args.before) === Boolean(args.after)) throw new Error('say which shot it is: --before <image> or --after <image>');
        const when = args.before ? 'before' : 'after';
        const image = str(args[when]) ?? rest[3];
        return show(pol.runPolishShot(root, { slug, screen, when, image, at: str(args.at) ?? null }), polishShotSchema, 'shot');
      }
      if (sub === 'check') {
        const r = pol.runPolishCheck(root, { slug });
        return show(r, polishCheckSchema, 'check', r.ok);
      }
      throw new Error('use `sureship polish start|screens|shot|check <name>`');
    }
    case 'investigate': {
      const [sub, slug] = rest;
      const inv = await import('./commands/investigate.js');
      const { investigationStartSchema, investigationCheckSchema, investigationHandSchema } = await import('./investigation.js');
      const str = (v) => (typeof v === 'string' ? v : undefined);
      if (sub === 'start') {
        const r = inv.runInvestigateStart(root, { slug, title: str(args.title) });
        console.log(args.json ? JSON.stringify(assertValid(r, investigationStartSchema, 'investigate start'), null, 2) : inv.renderInvestigation(r, 'start'));
        return 0;
      }
      if (sub === 'check' || sub === 'done') {
        const r = sub === 'check' ? inv.runInvestigateCheck(root, { slug }) : inv.runInvestigateDone(root, { slug });
        if (args.json) console.log(JSON.stringify(assertValid(r, investigationCheckSchema, `investigate ${sub}`), null, 2));
        else (r.problems.length ? console.error : console.log)(inv.renderInvestigation(r, sub));
        return r.problems.length || (sub === 'done' && r.status !== 'found') ? 1 : 0;
      }
      if (sub === 'hand') {
        const r = await inv.runInvestigateHand(root, { slug, to: args.to, name: args.name, config: loadConfig(root), base: str(args.base) });
        if (args.json) console.log(JSON.stringify(assertValid(r, investigationHandSchema, 'investigate hand'), null, 2));
        else (r.ok ? console.log : console.error)(inv.renderInvestigation(r, 'hand'));
        return r.ok ? 0 : 1;
      }
      throw new Error('use `sureship investigate start|check|done|hand <name>`');
    }
    case 'audit': {
      const { runAudit, renderAudit } = await import('./commands/audit.js');
      const r = runAudit({ root, report: rest[0], version: args.version, baseline: args.baseline, force: args.force });
      console.log(args.json ? JSON.stringify(r, null, 2) : renderAudit(r));
      return 0;
    }
    case 'qa': {
      let gh = null;
      let reason = args.offline ? 'asked for --offline' : null;
      if (!args.offline) {
        try {
          gh = github(root);
        } catch (e) {
          reason = e.message;
        }
      }
      const r = await runQa({ root, gh, since: args.since, to: args.to ?? 'HEAD', version: args.version, force: args.force, dryRun: args.dryRun });
      if (args.json) {
        console.log(JSON.stringify({ file: r.file, written: r.written, release: r.release }, null, 2));
        return 0;
      }
      if (!r.written) {
        console.log(r.text);
        return 0;
      }
      const missing = r.release.prs.filter((p) => !p.steps).length;
      console.log(`sureship qa: wrote ${r.file} with ${r.release.prs.length} pull request${r.release.prs.length === 1 ? '' : 's'}${r.release.direct.length ? ` and ${r.release.direct.length} commit${r.release.direct.length === 1 ? '' : 's'} pushed without one` : ''}.`);
      if (missing) console.log(`  ${missing} of them give no test steps; the qa skill can suggest steps from each change.`);
      const reverted = r.release.prs.filter((p) => p.revertedBy).length;
      if (reverted) console.log(`  ${reverted} ${reverted === 1 ? 'was' : 'were'} reverted in this release.`);
      if (!gh) console.log(`  Read from git only (${reason}), so titles and steps come from commit messages.`);
      return 0;
    }
    case 'lessons': {
      const [sub, ...files] = rest;
      if (sub === 'match') {
        if (!files.length) throw new Error('give the files to match, e.g. `sureship lessons match src/ui/date.js`');
        const r = runLessonsMatch(root, files);
        if (args.json) console.log(JSON.stringify(r, null, 2));
        else console.log(renderMatch(r, files));
        return 0;
      }
      if (sub === 'index') {
        const { areas, errors, file } = runLessonsIndex(root);
        console.log(`sureship lessons: wrote ${file} (${areas.length} area${areas.length === 1 ? '' : 's'})`);
        for (const e of errors) console.error(`  ${e}`);
        return errors.length ? 1 : 0;
      }
      if (sub === 'check') {
        const r = runLessonsCheck(root);
        const waiting = r.drafts.filter((d) => d.status === 'draft');
        console.log(`sureship lessons: ${r.lessons} lesson${r.lessons === 1 ? '' : 's'} in ${r.areas.length} area${r.areas.length === 1 ? '' : 's'}, ${waiting.length} draft rule${waiting.length === 1 ? '' : 's'} waiting for a person`);
        for (const p of r.problems) console.error(`  ${p}`);
        return r.problems.length ? 1 : 0;
      }
      throw new Error('use `sureship lessons match <paths>`, `sureship lessons index` or `sureship lessons check`');
    }
    case 'retro': {
      const [first, topic] = rest;
      const config = loadConfig(root);
      if (first === 'accept' || first === 'reject') {
        const { draft, rulesFile } = runRetroDecide(root, config, { topic, decision: first, by: typeof args.by === 'string' ? args.by : undefined });
        console.log(
          draft.status === 'accepted'
            ? `sureship retro: accepted "${draft.topic}" and added this rule to ${rulesFile}:\n  ${draft.rule}\nCommit ${rulesFile} and .sureship/lessons/drafts.md.`
            : `sureship retro: kept "${draft.topic}" out of the review rules. Commit .sureship/lessons/drafts.md.`,
        );
        return 0;
      }
      const number = prNumber(first);
      const r = await runRetro({ root, config, gh: github(root), number });
      console.log(renderRetro(number, r));
      return 0;
    }
    default:
      console.error(`unknown command "${cmd}"\n`);
      console.log(HELP);
      return 64;
  }
}

// Behind a web proxy, start again with NODE_USE_ENV_PROXY=1 so fetch goes through it (src/proxy.js).
// The child keeps this terminal, so commands that ask a person still can. A signal sent to this
// process goes on to the child, and the child's end is this process's end, signal included.
function restartForProxy() {
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', [RESTART_MARK]: '1' },
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];
  // Ctrl-C reaches the child from the terminal too: this process waits for the child to end
  for (const sig of signals) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {
        child.kill(); // Windows passes on only some signals: end the child the plain way
      }
    });
  }
  child.on('error', (e) => {
    console.error(`sureship: couldn't start again to use the proxy: ${e.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      for (const sig of signals) process.removeAllListeners(sig);
      process.kill(process.pid, signal);
      setTimeout(() => process.exit(1), 1000); // where the signal can't end this process
      return;
    }
    process.exit(code ?? 1);
  });
}

if (needsProxyRestart()) {
  restartForProxy();
} else {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code ?? 0),
    (e) => {
      console.error(`sureship: ${e.message}`);
      // SURESHIP_DEBUG=1 shows where a bug in Sureship itself was thrown, for a report or the evals
      if (process.env.SURESHIP_DEBUG && [TypeError, ReferenceError, RangeError].some((C) => e instanceof C)) console.error(e.stack);
      process.exit(1);
    },
  );
}
