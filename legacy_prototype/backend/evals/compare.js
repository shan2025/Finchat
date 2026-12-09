#!/usr/bin/env node
// evals/compare.js — Sprint AD, Phase 6: is the runtime better than the
// baseline? Compares two eval reports (evals/run.js --out …) on what the sprint
// set out to move: pass rate, tokens per task, reasoning turns, how many runs
// end "budget_exceeded", and — where the reports carry them — how often native
// turns fell back to the JSON protocol and how often context was compacted.
//
//   node evals/compare.js evals/results/2026-12-10-abc1234.json
//   node evals/compare.js --base evals/baseline.json new.json
//   node evals/compare.js new.json --json            machine-readable
//   node evals/compare.js new.json --max-drop 0.05   exit 1 if the pass rate fell more than this
//
// Works from each report's raw results, so reports written before a field
// existed still compare on the fields they have. Spends no inference.
const fs = require('node:fs');
const path = require('node:path');

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const share = (n, d) => (d ? +(n / d).toFixed(3) : null);

/** The headline measures of one report's results. */
function measure(results) {
  const rs = results || [];
  const runs = rs.length;
  const withProtocol = rs.filter(r => r.protocol && typeof r.protocol === 'object');
  const nativeTurns = withProtocol.reduce((n, r) => n + (Number(r.protocol.native) || 0), 0);
  const jsonTurns = withProtocol.reduce((n, r) => n + (Number(r.protocol.json) || 0), 0);
  const withCompactions = rs.filter(r => typeof r.compactions === 'number');
  return {
    runs,
    passed: rs.filter(r => r.pass).length,
    passRate: share(rs.filter(r => r.pass).length, runs),
    medianTokens: median(rs.map(r => Number(r.tokens) || 0)),
    medianTurns: median(rs.filter(r => typeof r.iterations === 'number').map(r => r.iterations)),
    medianToolCalls: median(rs.map(r => (r.toolCalls || []).length)),
    budgetExceededShare: share(rs.filter(r => r.completionReason === 'budget_exceeded').length, runs),
    errorShare: share(rs.filter(r => r.error).length, runs),
    // Of the turns that ran, how many were native tool calls. Only reports
    // that recorded the protocol count; null when none did.
    nativeTurnShare: withProtocol.length ? share(nativeTurns, nativeTurns + jsonTurns) : null,
    compactedRunShare: withCompactions.length ? share(withCompactions.filter(r => r.compactions > 0).length, withCompactions.length) : null
  };
}

function byAgent(results) {
  const groups = {};
  for (const r of results || []) (groups[r.agent] = groups[r.agent] || []).push(r);
  return Object.fromEntries(Object.entries(groups).map(([a, rs]) => [a, measure(rs)]));
}

/** Tasks whose outcome changed between the two reports (any repetition passing counts as a pass). */
function taskChanges(base, next) {
  const outcome = (results) => {
    const m = new Map();
    for (const r of results || []) m.set(r.id, (m.get(r.id) || false) || !!r.pass);
    return m;
  };
  const a = outcome(base), b = outcome(next);
  const fixed = [], broke = [], added = [], removed = [];
  for (const [id, pass] of b) {
    if (!a.has(id)) added.push(id);
    else if (pass && !a.get(id)) fixed.push(id);
    else if (!pass && a.get(id)) broke.push(id);
  }
  for (const id of a.keys()) if (!b.has(id)) removed.push(id);
  return { fixed, broke, added, removed };
}

function compare(baseReport, nextReport) {
  const base = measure(baseReport.results);
  const next = measure(nextReport.results);
  const delta = {};
  for (const k of Object.keys(next)) {
    delta[k] = typeof base[k] === 'number' && typeof next[k] === 'number' ? +(next[k] - base[k]).toFixed(3) : null;
  }
  return {
    base: { sha: baseReport.sha, date: baseReport.date, native: !!baseReport.native, ...base },
    next: { sha: nextReport.sha, date: nextReport.date, native: !!nextReport.native, ...next },
    delta,
    agents: { base: byAgent(baseReport.results), next: byAgent(nextReport.results) },
    tasks: taskChanges(baseReport.results, nextReport.results)
  };
}

const LINES = [
  ['passRate', 'pass rate', 'pct', 'up'],
  ['medianTokens', 'median tokens per task', 'int', 'down'],
  ['medianTurns', 'median reasoning turns', 'int', 'down'],
  ['medianToolCalls', 'median tool calls', 'int', null],
  ['budgetExceededShare', 'runs ending budget_exceeded', 'pct', 'down'],
  ['errorShare', 'runs ending in an error', 'pct', 'down'],
  ['nativeTurnShare', 'turns on native tool calling', 'pct', null],
  ['compactedRunShare', 'runs that compacted context', 'pct', null]
];

function fmt(v, kind) {
  if (v == null) return '—';
  return kind === 'pct' ? `${Math.round(v * 1000) / 10}%` : String(v);
}

function render(c) {
  const out = [];
  out.push(`base  ${c.base.sha || '?'}  ${String(c.base.date || '').slice(0, 10)}${c.base.native ? '  (native)' : ''}  ${c.base.runs} runs`);
  out.push(`next  ${c.next.sha || '?'}  ${String(c.next.date || '').slice(0, 10)}${c.next.native ? '  (native)' : ''}  ${c.next.runs} runs`);
  out.push('');
  for (const [k, label, kind, better] of LINES) {
    const d = c.delta[k];
    let mark = '';
    if (d != null && d !== 0 && better) mark = (d > 0) === (better === 'up') ? '  better' : '  worse';
    const ds = d == null ? '' : `  (${d > 0 ? '+' : ''}${kind === 'pct' ? Math.round(d * 1000) / 10 + ' pts' : d})`;
    out.push(`${label.padEnd(32)} ${fmt(c.base[k], kind).padStart(8)} → ${fmt(c.next[k], kind).padEnd(8)}${ds}${mark}`);
  }
  out.push('');
  const agents = [...new Set([...Object.keys(c.agents.base), ...Object.keys(c.agents.next)])].sort();
  out.push('agent       pass rate          median tokens');
  for (const a of agents) {
    const b = c.agents.base[a] || {}, n = c.agents.next[a] || {};
    out.push(`${a.padEnd(11)} ${fmt(b.passRate, 'pct').padStart(6)} → ${fmt(n.passRate, 'pct').padEnd(8)} ${String(b.medianTokens ?? '—').padStart(6)} → ${n.medianTokens ?? '—'}`);
  }
  const t = c.tasks;
  if (t.broke.length) out.push('', `now failing: ${t.broke.join(', ')}`);
  if (t.fixed.length) out.push('', `now passing: ${t.fixed.join(', ')}`);
  if (t.added.length) out.push('', `new tasks: ${t.added.join(', ')}`);
  if (t.removed.length) out.push('', `tasks missing from the new report: ${t.removed.join(', ')}`);
  return out.join('\n');
}

function main(argv) {
  let basePath = path.join(__dirname, 'baseline.json');
  let nextPath = null, json = false, maxDrop = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') basePath = argv[++i];
    else if (a === '--json') json = true;
    else if (a === '--max-drop') maxDrop = Number(argv[++i]);
    else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 14).join('\n')); return 0; }
    else if (!nextPath) nextPath = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!nextPath) throw new Error('usage: node evals/compare.js [--base baseline.json] <new-report.json>');
  const read = (p) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
  const c = compare(read(basePath), read(nextPath));
  console.log(json ? JSON.stringify(c, null, 2) : render(c));
  if (maxDrop != null && c.delta.passRate != null && c.delta.passRate < -maxDrop) {
    console.error(`\npass rate fell ${Math.round(-c.delta.passRate * 1000) / 10} points, more than the ${maxDrop * 100}% allowed`);
    return 1;
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

module.exports = { measure, byAgent, taskChanges, compare, render };
