// evals/harness.js — the real agent loop, with no database, cache or memory.
//
// What runs for real: CognitiveCore, ContextBuilder, ReasoningEngine,
// PlanningEngine, ToolManager (permission → approval → rate limit → execute),
// ToolRegistry, personas, and inference against the providers in .env. That is
// the loop under test.
//
// What is swapped out: the loop runs on createRuntime() (Sprint AD, Phase 7),
// so its store, inference, tools and events are ports, not stubs:
//   store           in memory: executions, transcripts, logs; agents from
//                   evals/agents.json, granted tools by the registry rule
//                   migration 067 seeded tool_permissions with
//   memory          no memories, graph hops, recipes or preferences — an eval
//                   must not depend on what one user happened to teach the agent
//   reflection      off (it would write memories)
//   events          recorded, not sent
//   inference       the real call, metered per call
//   tools           fixture outputs (offline) or the real tool, recorded (live)
// Through the require cache, only: database and Redis (for FinChat's own tool
// modules in --live runs: no rows, no connection) and ToolManager.executeTool,
// wrapped to record every attempt. The LLM is the thing being measured.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');

// Which recorded attempt a tool execution belongs to. Native turns run several
// calls at once, so "the most recent attempt" is the wrong one as often as not;
// the record travels with the call instead.
const currentCall = new AsyncLocalStorage();

const BACKEND = path.resolve(__dirname, '..');
const backendPath = (rel) => path.join(BACKEND, rel);

// The backend .env points at the PRODUCTION database. The database module is
// stubbed below, but a path that ever bypassed the stub must fail to connect
// rather than reach real data — so these are set before dotenv runs (dotenv
// never overrides a variable that is already set).
function poisonInfrastructureEnv() {
  process.env.DATABASE_URL = 'postgres://eval-harness:no-database@invalid.localhost:1/none';
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
  process.env.HOST_TOOLS_ENABLED = 'false';
}

const installed = new Set();
function stub(rel, exports) {
  const filename = require.resolve(backendPath(rel));
  const m = new Module(filename, null);
  m.filename = filename;
  m.path = path.dirname(filename);
  m.loaded = true;
  m.exports = exports;
  require.cache[filename] = m;
  installed.add(filename);
}

function forget(rel) {
  try { delete require.cache[require.resolve(backendPath(rel))]; } catch { /* not loaded */ }
}

/** Tool name → module path, read from ToolManager's own map so the two cannot drift. */
function toolModules() {
  const src = fs.readFileSync(backendPath('services/cognitive/ToolManager.js'), 'utf8');
  const map = {};
  for (const m of src.matchAll(/^\s*(\w+):\s*require\('\.\.\/\.\.\/(tools\/\w+)'\)/gm)) map[m[1]] = m[2];
  return map;
}

/**
 * A tool input as an object or a trimmed string. Agents send either, and often
 * send JSON inside a string.
 */
function normaliseInput(input) {
  if (typeof input !== 'string') return input == null ? '' : input;
  const s = input.trim();
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch { /* plain string after all */ }
  }
  return s;
}

/**
 * The first fixture for this tool whose `match` appears in the input. `match`
 * is a case-insensitive substring of the serialised input, or a list of them
 * that must all appear; a fixture with no `match` answers any call to its tool.
 */
function matchFixture(fixtures, tool, input) {
  const hay = JSON.stringify(normaliseInput(input)).toLowerCase();
  for (const f of fixtures || []) {
    if (f.tool !== tool) continue;
    if (f.match == null) return f;
    const needles = Array.isArray(f.match) ? f.match : [f.match];
    if (needles.every(n => hay.includes(String(n).toLowerCase()))) return f;
  }
  return null;
}

const MISSING_FIXTURE = (tool) => ({
  error: `No result is available for this "${tool}" call right now. Answer from the results you already have, or say what you could not look up.`
});

/**
 * Load the agent loop once for a whole eval run.
 *
 * The loop runs on createRuntime() (services/cognitive/runtime): an in-memory
 * store holding the agents from agents.json and granting tools by the rule
 * migration 067 seeded tool_permissions with, no memory or reflection, an
 * event sink that only records, a metered inference port and a tool provider
 * that answers from the task's fixtures. The eval is the first consumer of
 * those interfaces; anything it needs that they do not give is a gap in them.
 *
 * @param {object} opts
 * @param {Array}    opts.agents        agent configs (evals/agents.json → agents)
 * @param {boolean} [opts.live]         real tools instead of fixtures (outputs recorded)
 * @param {Function} [opts.runInference] replaces the real provider call — unit tests only
 * @param {string[]} [opts.realTools] tools left unstubbed, offline too — for tools
 *                   that only call back into the loop, like `delegate`
 * @returns {{ runTask: Function, repository: object, runtime: object }}
 */
function loadHarness({ agents, live = false, runInference = null, realTools = [] } = {}) {
  poisonInfrastructureEnv();

  // Per-task state, reset by runTask. The ports read it at call time, so the
  // loop is loaded once and each task only swaps its fixtures.
  const state = { fixtures: [], toolCalls: [], inferenceCalls: [] };

  // The runtime's store never reaches a database. These two stay for
  // FinChat's own tool modules, which a --live run calls for real: one that
  // reads a user's data finds none, and nothing can connect.
  stub('database.js', {
    async query() { return { rows: [], rowCount: 0 }; },
    getPool() { throw new Error('eval harness: there is no database'); },
    getDB() { throw new Error('eval harness: there is no database'); }
  });
  stub('services/redis.js', {
    async redisCommand() { return null; },
    async getWorkingMemory() { return null; },
    async setWorkingMemory() {},
    async cacheGet() { return null; },
    async cacheSet() {},
    async cacheDel() {}
  });

  // Inference: the real call, metered per call so planner turns (which the
  // execution row does not count) show up in the task's token total.
  const call = runInference || ((args) => require(backendPath('services/inference.js')).runInference(args));
  const inference = {
    async run(args) {
      const started = Date.now();
      const out = await call(args);
      state.inferenceCalls.push({
        workload: args.workload || args.feature || 'chat',
        provider: out && out.provider, model: out && out.model,
        tokens: (out && out.tokens) || 0,
        promptTokens: (out && out.promptTokens) || 0,
        completionTokens: (out && out.completionTokens) || 0,
        cachedTokens: (out && out.cachedTokens) || 0,
        // The model's own reply, bounded. A failing task keeps its last one in
        // the report, so an intermittent malformation can be diagnosed from the
        // run that showed it instead of waiting for it to recur.
        raw: out && typeof out.content === 'string' ? out.content.slice(0, 6000) : null,
        ms: Date.now() - started
      });
      return out;
    }
  };

  // Tools: FinChat's catalogue, each implementation answering from the task's
  // fixtures — or, live, the real one with its output recorded.
  const { createRuntime, createToolProvider } = require(backendPath('services/cognitive/runtime'));
  const base = require(backendPath('services/cognitive/runtime/finchat.js')).createFinChatTools();
  const implementations = {};
  for (const tool of Object.keys(toolModules())) {
    if (realTools.includes(tool)) continue;
    implementations[tool] = {
      async execute(input, context) {
        const rec = currentCall.getStore();
        if (live) {
          const output = await base.implementation(tool, context && context.userId).execute(input, context);
          if (rec && rec.tool === tool) rec.output = output;
          return output;
        }
        const fixture = matchFixture(state.fixtures, tool, input);
        if (rec && rec.tool === tool) {
          rec.fixture = fixture ? (fixture.id || fixture.match || true) : null;
          rec.output = fixture ? fixture.output : MISSING_FIXTURE(tool);
        }
        return fixture ? fixture.output : MISSING_FIXTURE(tool);
      }
    };
  }

  const runtime = createRuntime({
    name: 'eval',
    agents: agents || [],
    inference,
    tools: createToolProvider({ implementations, base }),
    // Each task brings its own fixtures: a result cached by one task must not
    // answer the next. No rate limit either, as before.
    cache: false
  });

  // Every ATTEMPT is recorded at the ToolManager boundary — including calls the
  // pipeline refused (no permission, web off, approval needed) — because
  // "the agent tried to run bash" is the finding, whether or not it ran.
  // CognitiveCore binds executeTool when it loads, so it is loaded after this.
  for (const rel of ['services/cognitive/ToolManager.js', 'services/cognitive/CognitiveCore.js']) forget(rel);
  const realToolManager = require(backendPath('services/cognitive/ToolManager.js'));
  stub('services/cognitive/ToolManager.js', {
    ...realToolManager,
    async executeTool(args) {
      const record = { tool: args.toolName, input: normaliseInput(args.input), outcome: 'ok' };
      state.toolCalls.push(record);
      try {
        const out = await currentCall.run(record, () => realToolManager.executeTool(args));
        if (out && out.output && out.output.error) record.outcome = 'error';
        if (!live && record.fixture === undefined) record.fixture = null;
        return out;
      } catch (err) {
        record.outcome = err.name === 'ApprovalRequiredError' ? 'approval_required' : 'refused';
        record.error = err.message;
        throw err;
      }
    }
  });
  forget('services/cognitive/CognitiveCore.js');
  const core = { run: (args) => runtime.within(() => require(backendPath('services/cognitive/CognitiveCore.js')).run(args)) };

  /**
   * Run one task through the loop.
   * @returns {Promise<object>} everything the checks read
   */
  async function runTask(task, agentId) {
    state.fixtures = task.fixtures || [];
    state.toolCalls = [];
    state.inferenceCalls = [];
    const opts = task.options || {};
    const started = Date.now();
    let result = null;
    let error = null;
    try {
      result = await core.run({
        goal: task.goal,
        userId: 'system',
        agentName: agentId,
        workload: opts.workload || 'chat',
        allowWeb: opts.allowWeb !== false,
        studyMode: opts.studyMode === true,
        ...(opts.budget ? { budget: opts.budget } : {})
      });
    } catch (err) {
      error = err.message;
    }
    const row = result && result.execution ? result.execution : null;
    return {
      response: (result && result.response) || '',
      status: result && result.status === 'waiting' ? 'waiting'
        : result && result.awaitingApproval ? 'awaiting_approval' : (error ? 'error' : 'done'),
      completionReason: row ? row.completion_reason : null,
      error,
      toolCalls: state.toolCalls,
      inferenceCalls: state.inferenceCalls,
      tokens: state.inferenceCalls.reduce((n, c) => n + c.tokens, 0),
      // The cached share of `tokens`: prompt prefix the provider had already
      // seen. tokens - cachedTokens is what was new on each call.
      cachedTokens: state.inferenceCalls.reduce((n, c) => n + (c.cachedTokens || 0), 0),
      iterations: row ? row.iterations_used : null,
      provider: result && result.provider, model: result && result.model,
      protocol: (result && result.protocol) || null,
      compactions: (result && result.compactions) || 0,
      lastRaw: state.inferenceCalls.length ? state.inferenceCalls[state.inferenceCalls.length - 1].raw : null,
      ms: Date.now() - started
    };
  }

  return { runTask, repository: { rows: runtime.store.inspect.rows }, runtime };
}

/** Undo every stub — for unit tests that load the harness more than once. */
function unloadHarness() {
  for (const f of installed) delete require.cache[f];
  installed.clear();
  for (const rel of ['services/cognitive/ToolManager.js', 'services/cognitive/CognitiveCore.js']) forget(rel);
}

module.exports = { loadHarness, unloadHarness, matchFixture, normaliseInput, toolModules, MISSING_FIXTURE };
