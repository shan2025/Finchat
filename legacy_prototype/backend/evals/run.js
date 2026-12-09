#!/usr/bin/env node
// evals/run.js — run the agent eval suite and score it.
//
//   node evals/run.js                     every task, offline (fixtures), real inference
//   node evals/run.js --agent aurelius    one agent's tasks
//   node evals/run.js --task plato-capital --task nova-papers
//   node evals/run.js --list              print the tasks, run nothing
//   node evals/run.js --repeat 3          each task 3 times (models are not deterministic)
//   node evals/run.js --judge             also run "judge" checks (a second model grades)
//   node evals/run.js --live              real tools instead of fixtures (network; outputs recorded)
//   node evals/run.js --out evals/baseline.json
//   node evals/run.js --min-pass-rate 0.8 exit 1 below this (for CI)
//   node evals/run.js --rescore evals/baseline.json   re-run the checks on a saved report, no inference
//   node evals/run.js --native            run with native tool calling switched on (NATIVE_TOOL_CALLING=on)
//   node evals/run.js --no-compare        skip the comparison with evals/baseline.json printed after a run
//
// After a run the report is compared with evals/baseline.json (evals/compare.js):
// pass rate, tokens, turns, budget_exceeded share, native turns, compactions.
//
// Spends inference from the providers in .env. No database is touched: see harness.js.
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { evaluate } = require('./checks');

const EVALS = __dirname;

function parseArgs(argv) {
  const args = { agents: [], tasks: [], repeat: 1, list: false, live: false, judge: false, out: null, minPassRate: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--agent') args.agents.push(next());
    else if (a === '--task') args.tasks.push(next());
    else if (a === '--repeat') args.repeat = Math.max(1, parseInt(next(), 10) || 1);
    else if (a === '--list') args.list = true;
    else if (a === '--live') args.live = true;
    else if (a === '--judge') args.judge = true;
    else if (a === '--out') args.out = next();
    else if (a === '--min-pass-rate') args.minPassRate = Number(next());
    else if (a === '--rescore') args.rescore = next();
    else if (a === '--native') args.native = true;
    else if (a === '--no-compare') args.noCompare = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

/** Every task in evals/tasks/*.json, tagged with its agent. */
function loadTasks() {
  const dir = path.join(EVALS, 'tasks');
  const tasks = [];
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const suite = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const t of suite.tasks) tasks.push({ ...t, agent: t.agent || suite.agent, file });
  }
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new Error(`duplicate task id: ${t.id}`);
    ids.add(t.id);
  }
  return tasks;
}

function selectTasks(tasks, { agents, tasks: ids }) {
  return tasks.filter(t =>
    (agents.length === 0 || agents.includes(t.agent)) &&
    (ids.length === 0 || ids.includes(t.id)));
}

function gitSha() {
  try { return execSync('git rev-parse --short HEAD', { cwd: EVALS, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'nosha'; }
}

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** A judge on the extraction route, preferring a different provider from the agents' default. */
function makeJudge(runInference) {
  return async ({ goal, response, rubric }) => {
    const out = await runInference({
      messages: [
        { role: 'system', content: 'You grade an AI assistant\'s answer against a rubric. Reply with ONLY a JSON object: {"pass": true|false, "reason": "<one sentence>"}.' },
        { role: 'user', content: `QUESTION:\n${goal}\n\nANSWER:\n${response}\n\nRUBRIC:\n${rubric}` }
      ],
      temperature: 0, jsonMode: true, workload: 'extraction', feature: 'eval_judge',
      preferProvider: process.env.EVAL_JUDGE_PROVIDER || 'gemini'
    });
    try { return JSON.parse(out.content); } catch { return { pass: false, reason: 'judge reply was not JSON' }; }
  };
}

function summarise(results) {
  const byAgent = {};
  for (const r of results) {
    const a = (byAgent[r.agent] = byAgent[r.agent] || { runs: 0, passed: 0, tokens: [], toolCalls: [] });
    a.runs++;
    if (r.pass) a.passed++;
    a.tokens.push(r.tokens);
    a.toolCalls.push(r.toolCalls.length);
  }
  const agents = Object.fromEntries(Object.entries(byAgent).map(([k, v]) => [k, {
    runs: v.runs, passed: v.passed, passRate: +(v.passed / v.runs).toFixed(3),
    medianTokens: median(v.tokens), medianToolCalls: median(v.toolCalls)
  }]));
  const passed = results.filter(r => r.pass).length;
  // Older reports carry no cache figures; leave the cache fields out for them
  // rather than reporting a misleading zero.
  const withCache = results.filter(r => typeof r.cachedTokens === 'number');
  const cache = withCache.length === results.length && results.length ? {
    totalTokens: results.reduce((n, r) => n + r.tokens, 0),
    totalCachedTokens: results.reduce((n, r) => n + r.cachedTokens, 0),
    medianUncachedTokens: median(results.map(r => r.tokens - r.cachedTokens))
  } : {};
  const { measure } = require('./compare');
  const m = measure(results);
  return {
    runs: results.length, passed,
    passRate: results.length ? +(passed / results.length).toFixed(3) : 0,
    medianTokens: median(results.map(r => r.tokens)),
    medianTurns: m.medianTurns,
    budgetExceededShare: m.budgetExceededShare,
    ...(m.nativeTurnShare != null ? { nativeTurnShare: m.nativeTurnShare } : {}),
    ...(m.compactedRunShare != null ? { compactedRunShare: m.compactedRunShare } : {}),
    ...cache,
    unfixturedCalls: results.reduce((n, r) => n + r.toolCalls.filter(c => c.fixture === null).length, 0),
    agents
  };
}

/**
 * Re-score a saved report against the CURRENT task checks, without spending
 * inference — for when a check was wrong, not the agent. Tool outputs missing
 * from older reports are rebuilt from the task's fixtures.
 */
async function rescore(report, tasks) {
  const { matchFixture, MISSING_FIXTURE } = require('./harness');
  const byId = new Map(tasks.map(t => [t.id, t]));
  const results = [];
  for (const r of report.results) {
    const task = byId.get(r.id);
    if (!task) continue;
    const toolCalls = r.toolCalls.map(c => ({
      ...c,
      output: c.output !== undefined ? c.output
        : c.outcome === 'refused' ? undefined
          : ((matchFixture(task.fixtures, c.tool, c.input) || {}).output ?? MISSING_FIXTURE(c.tool))
    }));
    const run = { response: r.response, toolCalls, tokens: r.tokens, completionReason: r.completionReason, error: r.error };
    const verdict = await evaluate(task, run);
    results.push({ ...r, toolCalls, pass: verdict.pass, checks: verdict.results });
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 17).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }

  if (args.rescore) {
    const file = path.resolve(args.rescore);
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    const results = await rescore(report, loadTasks());
    for (const r of results) {
      const failed = r.checks.filter(c => c.pass === false);
      console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id}${failed.length ? `\n      ${failed.map(f => `${f.type}: ${f.detail}`).join('; ')}` : ''}`);
    }
    const summary = summarise(results);
    fs.writeFileSync(file, JSON.stringify({ ...report, rescoredAt: new Date().toISOString(), summary, results }, null, 2) + '\n');
    console.log(`\n${summary.passed}/${summary.runs} passed (${Math.round(summary.passRate * 100)}%) — rewrote ${path.relative(process.cwd(), file)}`);
    return 0;
  }

  const tasks = selectTasks(loadTasks(), args);
  if (args.list) {
    for (const t of tasks) console.log(`${t.agent.padEnd(9)} ${t.id.padEnd(34)} ${t.goal}`);
    console.log(`\n${tasks.length} task(s)`);
    return 0;
  }
  if (!tasks.length) { console.error('no tasks matched'); return 1; }

  if (args.native) process.env.NATIVE_TOOL_CALLING = 'on';
  const { agents } = JSON.parse(fs.readFileSync(path.join(EVALS, 'agents.json'), 'utf8'));
  const { loadHarness } = require('./harness');
  const harness = loadHarness({ agents, live: args.live });
  const judge = args.judge ? makeJudge(require('../services/inference').runInference) : null;

  console.log(`Running ${tasks.length} task(s) × ${args.repeat}${args.live ? ' (LIVE tools)' : ''}\n`);
  const results = [];
  for (const task of tasks) {
    for (let rep = 0; rep < args.repeat; rep++) {
      const run = await harness.runTask(task, task.agent);
      const verdict = await evaluate(task, run, { judge });
      const failed = verdict.results.filter(r => r.pass === false);
      results.push({
        id: task.id, agent: task.agent, rep, pass: verdict.pass,
        checks: verdict.results, error: run.error, completionReason: run.completionReason,
        tokens: run.tokens, cachedTokens: run.cachedTokens, iterations: run.iterations, ms: run.ms,
        provider: run.provider, model: run.model, protocol: run.protocol, compactions: run.compactions,
        // Outputs are kept so --rescore can re-run checks like `cites` later.
        toolCalls: run.toolCalls.map(c => ({ tool: c.tool, input: c.input, outcome: c.outcome, fixture: c.fixture ?? null, output: c.output })),
        response: run.response,
        ...(verdict.pass ? {} : { lastRaw: run.lastRaw })
      });
      const mark = verdict.pass ? 'PASS' : 'FAIL';
      const why = run.error ? `error: ${run.error}` : failed.map(f => `${f.type}: ${f.detail}`).join('; ');
      console.log(`${mark}  ${task.id.padEnd(34)} ${String(run.tokens).padStart(6)} tok  ${run.toolCalls.map(c => c.tool).join(',') || '-'}${why ? `\n      ${why}` : ''}`);
    }
  }

  const summary = summarise(results);
  const sha = gitSha();
  const report = { sha, date: new Date().toISOString(), live: args.live, native: !!args.native, repeat: args.repeat, summary, results };
  const out = args.out
    ? path.resolve(args.out)
    : path.join(EVALS, 'results', `${new Date().toISOString().slice(0, 10)}-${sha}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');

  console.log(`\n${summary.passed}/${summary.runs} passed (${Math.round(summary.passRate * 100)}%), median ${summary.medianTokens} tokens`);
  if (summary.totalTokens) {
    const pct = Math.round((summary.totalCachedTokens / summary.totalTokens) * 100);
    console.log(`  ${summary.totalCachedTokens} of ${summary.totalTokens} tokens were cached prefix (${pct}%); median uncached ${summary.medianUncachedTokens} per task`);
  }
  for (const [agent, a] of Object.entries(summary.agents)) {
    console.log(`  ${agent.padEnd(9)} ${a.passed}/${a.runs}  median ${a.medianTokens} tok, ${a.medianToolCalls} tool call(s)`);
  }
  if (summary.unfixturedCalls) console.log(`  ${summary.unfixturedCalls} tool call(s) had no fixture — see "fixture": null in the report`);
  console.log(`Report: ${path.relative(process.cwd(), out)}`);

  const baselinePath = path.join(EVALS, 'baseline.json');
  if (!args.noCompare && fs.existsSync(baselinePath) && path.resolve(out) !== baselinePath) {
    const { compare, render } = require('./compare');
    console.log('\nAgainst evals/baseline.json:\n' + render(compare(JSON.parse(fs.readFileSync(baselinePath, 'utf8')), report)));
  }

  if (args.minPassRate != null && summary.passRate < args.minPassRate) return 1;
  return 0;
}

if (require.main === module) {
  main().then(code => process.exit(code), err => { console.error(err); process.exit(1); });
}

module.exports = { parseArgs, loadTasks, selectTasks, summarise, median, rescore };
