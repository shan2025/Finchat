#!/usr/bin/env node
// bin/finchat-agent.js — run one of FinChat's agents from the command line
// (Sprint AD, Phase 7).
//
//   finchat-agent run --agent nova "Three 2025 papers on retrieval-augmented generation"
//   finchat-agent run --agent aurelius --json "AAPL price and today's news"
//   finchat-agent agents
//
// The real loop on createRuntime(): an in-memory store, no FinChat database,
// Redis, memory or EventBus. Inference is FinChat's provider router with the
// keys in the environment (.env). Tools are FinChat's; those that read a
// user's FinChat data (portfolio, watchlist, ...) have no database here and
// return an error the agent has to work around. Host tools stay off.
//
// Approval tiers apply as in the app. A run that stops for approval exits 3
// and names the tool; --approve <tool>[,<tool>] approves those in advance and
// the run continues on its own.
//
// Exit codes: 0 answered, 1 failed (including every provider failing), 2 usage,
// 3 waiting for approval.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const BACKEND = path.resolve(__dirname, '..');
const USAGE = `Usage:
  finchat-agent run --agent <id> [options] "<goal>"
  finchat-agent agents [--agents <file>]

Options for run:
  --agent <id>          which agent runs the goal (required)
  --approve <tools>     comma-separated tools approved in advance (e.g. watchlist,gmail)
  --json                print one JSON object instead of text
  --quiet               no progress lines on stderr
  --no-web              do not offer web tools
  --agents <file>       agent configs (default: evals/agents.json)
  --max-tokens <n>      token ceiling for the run
  --max-tool-calls <n>  tool-call ceiling for the run
  -h, --help            this text
`;

function parseArgs(argv) {
  const out = { _: [], approve: [], json: false, quiet: false, allowWeb: true, help: false };
  const takes = { '--agent': 'agent', '--approve': 'approve', '--agents': 'agentsFile', '--max-tokens': 'maxTokens', '--max-tool-calls': 'maxToolCalls' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--no-web') out.allowWeb = false;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (takes[a]) {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      if (a === '--approve') out.approve.push(...v.split(',').map(s => s.trim()).filter(Boolean));
      else out[takes[a]] = v;
    } else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
    else out._.push(a);
  }
  return out;
}

class UsageError extends Error {}

// The backend .env points at the PRODUCTION database. Nothing here should
// reach it — the store is in memory — but in case a path ever does, these are
// set before dotenv runs (dotenv never overrides a set variable) and the
// database and Redis modules are replaced by ones that refuse.
const touched = [];
function installGuards() {
  process.env.DATABASE_URL = 'postgres://finchat-agent:no-database@invalid.localhost:1/none';
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
  process.env.HOST_TOOLS_ENABLED = 'false';
  const refuse = (label) => new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return (..._args) => { touched.push(`${label}.${String(prop)}`); throw new Error(`finchat-agent has no ${label}`); };
    }
  });
  for (const [rel, label] of [['database.js', 'database'], ['services/redis.js', 'redis']]) {
    const filename = require.resolve(path.join(BACKEND, rel));
    const m = new Module(filename, null);
    m.filename = filename; m.loaded = true; m.exports = refuse(label);
    require.cache[filename] = m;
  }
}

function loadAgents(file) {
  const p = path.resolve(file || path.join(BACKEND, 'evals', 'agents.json'));
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  return Array.isArray(raw) ? raw : raw.agents || [];
}

function progressLine(name, p) {
  if (name !== 'brain:pulse' || !p) return null;
  if (p.type === 'tool_start') return `→ ${p.tool}${p.why ? `  (${String(p.why).slice(0, 80)})` : ''}`;
  if (p.type === 'tool_end') return p.error ? `✗ ${p.tool}: ${String(p.error).slice(0, 120)}` : `✓ ${p.tool}${p.durationMs != null ? ` ${p.durationMs}ms` : ''}`;
  if (p.type === 'done') return `· done (${p.completionReason}, ${p.tokensUsed || 0} tokens)`;
  return null;
}

/**
 * @param {string[]} argv
 * @param {object} [io]
 * @param {object} [io.stdout] { write }
 * @param {object} [io.stderr] { write }
 * @param {object} [io.runtime] extra createRuntime options (tests pass a scripted inference and tools)
 * @returns {Promise<number>} the exit code
 */
async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    stderr.write(`finchat-agent: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  const [command, ...rest] = args._;
  if (args.help || !command) { (args.help ? stdout : stderr).write(USAGE); return args.help ? 0 : 2; }

  installGuards();

  let agents;
  try {
    agents = loadAgents(args.agentsFile);
  } catch (err) {
    stderr.write(`finchat-agent: could not read agent configs: ${err.message}\n`);
    return 1;
  }

  if (command === 'agents') {
    for (const a of agents) stdout.write(`${a.agentId}\t${(a.tools || []).join(', ')}\n`);
    return 0;
  }
  if (command !== 'run') { stderr.write(`finchat-agent: unknown command "${command}"\n\n${USAGE}`); return 2; }

  const goal = rest.join(' ').trim();
  if (!args.agent) { stderr.write(`finchat-agent: --agent is required\n\n${USAGE}`); return 2; }
  if (!goal) { stderr.write(`finchat-agent: no goal given\n\n${USAGE}`); return 2; }
  if (!agents.some(a => a.agentId === args.agent)) {
    stderr.write(`finchat-agent: no agent "${args.agent}" (have: ${agents.map(a => a.agentId).join(', ')})\n`);
    return 2;
  }

  const { createRuntime } = require('../services/cognitive/runtime');
  const { createFinChatInference } = require('../services/cognitive/runtime/finchat');
  const finchatInference = createFinChatInference();
  const rt = createRuntime({
    name: 'cli',
    agents,
    // As the system user: the router then uses the keys in the environment
    // and never looks up a FinChat user's stored keys.
    inference: { run: (a) => finchatInference.run({ ...a, userId: 'system' }) },
    onEvent: (kind, name, payload) => {
      if (args.quiet || args.json || kind !== 'event') return;
      const line = progressLine(name, payload);
      if (line) stderr.write(line + '\n');
    },
    ...(io.runtime || {})
  });

  const budget = {};
  if (args.maxTokens) budget.maxTokens = Number(args.maxTokens);
  if (args.maxToolCalls) budget.maxToolCalls = Number(args.maxToolCalls);

  const started = Date.now();
  let out;
  try {
    out = await rt.run({
      agentName: args.agent, goal, allowWeb: args.allowWeb, workload: 'chat',
      approvedTools: args.approve,
      ...(Object.keys(budget).length ? { budget } : {})
    });
    // A tool approved in advance is still asked about the first time a run
    // reaches it when the run was parked by something else; continue while
    // the pending call is one the user approved. Bounded, like the loop.
    for (let round = 0; round < 5 && out && out.awaitingApproval && args.approve.includes(out.awaitingApproval.tool); round++) {
      if (!args.quiet && !args.json) stderr.write(`· approved ${out.awaitingApproval.tool}, continuing\n`);
      out = await rt.resume(out.executionId, { approvedTools: args.approve, resumptionMessage: 'Approved on the command line' });
    }
  } catch (err) {
    if (args.json) stdout.write(JSON.stringify({ status: 'error', error: err.message }) + '\n');
    else stderr.write(`finchat-agent: run failed: ${err.message}\n`);
    return 1;
  }

  const row = rt.store.inspect ? rt.store.inspect.rows.get(out.executionId) : null;
  const waiting = out.awaitingApproval || null;
  const toolCalls = rt.store.inspect
    ? [...rt.store.inspect.toolCalls.values()].map(c => ({ tool: c.tool_name, status: c.status }))
    : [];
  // The loop answers even when every provider failed (with an apology), and
  // records completion_reason 'error'. A script must be able to tell.
  const failed = !waiting && row && row.completion_reason === 'error';
  const summary = {
    status: waiting ? 'awaiting_approval' : failed ? 'error' : 'done',
    agent: args.agent,
    executionId: out.executionId,
    response: out.response,
    completionReason: row ? row.completion_reason : null,
    awaitingApproval: waiting,
    toolCalls,
    tokens: row ? row.tokens_used : null,
    iterations: row ? row.iterations_used : null,
    provider: out.provider || null,
    model: out.model || null,
    ms: Date.now() - started
  };

  if (args.json) stdout.write(JSON.stringify(summary) + '\n');
  else {
    stdout.write(String(out.response || '').trim() + '\n');
    if (waiting) {
      stderr.write(`\nWaiting for approval: ${args.agent} wants to run "${waiting.tool}" (${waiting.risk || 'unknown'} risk).\n` +
        `Run again with --approve ${waiting.tool} to allow it.\n`);
    }
    if (failed) stderr.write('\nfinchat-agent: the run ended in an error (see above); exit 1.\n');
  }
  return waiting ? 3 : failed ? 1 : 0;
}

module.exports = { main, parseArgs, progressLine, touched, USAGE };

if (require.main === module) {
  // `finchat-agent agents | head` closes the pipe early; that is not an error.
  process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); throw err; });
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; setImmediate(() => process.exit(code)); },
    (err) => { process.stderr.write(`finchat-agent: ${err.stack || err.message}\n`); process.exit(1); }
  );
}
